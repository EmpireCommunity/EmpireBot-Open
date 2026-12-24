import { BlockList, isIP, isIPv4 } from 'node:net';

import type { ProxyTrust } from '@empirecommunity/bot-core';

/** Whose request it is, for the limits (docs/contracts/panel.md, "Session" and "Limits"). Never logged or stored. */

// The eight groups of an IPv6 address, as numbers. The input passed isIP.
function groupsOf(address: string): number[] {
  const [head = '', tail] = address.split('::');
  const parse = (part: string) =>
    part === ''
      ? []
      : part.split(':').flatMap((group) => {
          if (!group.includes('.')) return [Number.parseInt(group, 16)];
          const [a = 0, b = 0, c = 0, d = 0] = group.split('.').map(Number);
          return [(a << 8) | b, (c << 8) | d];
        });
  const first = parse(head);
  if (tail === undefined) return first;
  const last = parse(tail);
  return [...first, ...Array<number>(8 - first.length - last.length).fill(0), ...last];
}

/** An address as the limits and the proxy list compare it, an IPv4-mapped one as IPv4; null when it is not one. */
export function normalizeAddress(text: string): string | null {
  const address = text.split('%')[0] ?? '';
  const version = isIP(address);
  if (version === 0) return null;
  if (version === 4) return address;
  const groups = groupsOf(address);
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    const [high = 0, low = 0] = groups.slice(6);
    return [high >> 8, high & 255, low >> 8, low & 255].join('.');
  }
  return groups.map((group) => group.toString(16)).join(':');
}

/** What one client is: an IPv4 address, or the /64 of an IPv6 one; `site` is the /48, for IPv6 only. */
export function clientOf(address: string): { readonly client: string; readonly site?: string } {
  if (isIPv4(address)) return { client: address };
  const groups = address.split(':');
  return { client: groups.slice(0, 4).join(':'), site: groups.slice(0, 3).join(':') };
}

/**
 * The address a request comes from: that of the connection, unless it is a trusted proxy, and then the right-most
 * address of the one header that is not one. A header that is missing, repeated or invalid counts for nothing.
 */
export function createClientAddress(trust: ProxyTrust | undefined) {
  const trusted = new BlockList();
  for (const { address, prefix, family } of trust?.proxies ?? []) trusted.addSubnet(address, prefix, family);
  const isTrusted = (address: string) => trusted.check(address, isIPv4(address) ? 'ipv4' : 'ipv6');

  return (connection: string, rawHeaders: readonly string[]): string => {
    const own = normalizeAddress(connection) ?? '0.0.0.0';
    if (!trust || !isTrusted(own)) return own;
    // Names and values alternate: every occurrence of the header, unjoined.
    const values = rawHeaders.filter((_, at) => at % 2 === 1 && rawHeaders[at - 1]?.toLowerCase() === trust.header);
    const [value, ...more] = values;
    if (value === undefined || more.length > 0) return own;
    for (const entry of value.split(',').reverse()) {
      const address = normalizeAddress(entry.trim());
      if (address === null) return own;
      if (!isTrusted(address)) return address;
    }
    return own;
  };
}
