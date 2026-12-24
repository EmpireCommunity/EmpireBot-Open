import type { ProxyTrust } from '@empirecommunity/bot-core';
import { describe, expect, it } from 'vitest';

import { clientOf, createClientAddress, normalizeAddress } from './address.js';

const trust: ProxyTrust = {
  header: 'x-forwarded-for',
  proxies: [
    { address: '10.0.0.0', prefix: 8, family: 'ipv4' },
    { address: 'fd00::', prefix: 8, family: 'ipv6' },
  ],
};
const from = createClientAddress(trust);
const header = (...values: string[]) => values.flatMap((value) => ['X-Forwarded-For', value]);

describe('the address of a client', () => {
  it.each([
    ['203.0.113.7', '203.0.113.7'],
    ['::ffff:203.0.113.7', '203.0.113.7'],
    ['::ffff:cb00:7107', '203.0.113.7'],
    ['2001:DB8::1', '2001:db8:0:0:0:0:0:1'],
    ['fe80::1%eth0', 'fe80:0:0:0:0:0:0:1'],
    ['unknown', null],
    ['203.0.113.7:443', null],
  ])('reads %s as %s', (text, expected) => {
    expect(normalizeAddress(text)).toBe(expected);
  });

  it('counts IPv4 apart, two mapped ones included, and IPv6 by its /64 within a /48', () => {
    const of = (address: string) => clientOf(normalizeAddress(address) ?? '');

    expect(of('::ffff:203.0.113.7')).not.toEqual(of('::ffff:203.0.113.8'));
    expect(of('2001:db8:1:2::1')).toEqual(of('2001:db8:1:2:ffff::9'));
    expect(of('2001:db8:1:3::1').client).not.toBe(of('2001:db8:1:2::1').client);
    expect(of('2001:db8:1:3::1').site).toBe(of('2001:db8:1:2::1').site);
  });

  it('is that of the connection when it is no trusted proxy, whatever the header says', () => {
    expect(from('203.0.113.7', header('198.51.100.1'))).toBe('203.0.113.7');
    expect(createClientAddress(undefined)('10.0.0.1', header('198.51.100.1'))).toBe('10.0.0.1');
  });

  it('is the right-most address of the header that is not a trusted proxy', () => {
    expect(from('10.0.0.1', header('192.0.2.9, 198.51.100.1, 10.0.0.2'))).toBe('198.51.100.1');
    expect(from('::ffff:10.0.0.1', header('::ffff:198.51.100.1'))).toBe('198.51.100.1');
    expect(from('fd00::1', header('2001:db8::5'))).toBe('2001:db8:0:0:0:0:0:5');
  });

  it.each([
    ['missing', []],
    ['repeated', header('198.51.100.1', '198.51.100.2')],
    ['not an address', header('someone')],
    ['ending in what is not one', header('198.51.100.1, ')],
    ['of proxies only', header('10.0.0.2, 10.0.0.3')],
  ])('is that of the proxy when its header is %s', (_, headers) => {
    expect(from('10.0.0.1', headers)).toBe('10.0.0.1');
  });
});
