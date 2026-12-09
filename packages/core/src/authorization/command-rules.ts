import type { AuthorizationFacts, FactRule } from '@empirecommunity/bot-contracts';

/**
 * Where a request was made, for channel rules: the channel, the parent of a thread and the category above them.
 * Undefined when the request names no channel; null when part of the chain is not known.
 */
export function channelChain(
  channelId: string | undefined,
  threadParentId: string | null | undefined,
  channel: AuthorizationFacts['channel'],
): readonly string[] | null | undefined {
  if (channelId === undefined) return undefined;
  if (threadParentId === null || channel === null) return null;
  const own = threadParentId === undefined ? [channelId] : [channelId, threadParentId];
  return channel.parentId === null ? own : [...own, channel.parentId];
}

// Any matching deny refuses; with at least one allow, one of them must match.
function refuses(rules: readonly FactRule[], subjects: readonly string[]): boolean {
  const matches = ({ subjectId }: FactRule) => subjects.includes(subjectId);
  const allows = rules.filter(({ effect }) => effect === 'allow');
  const denied = rules.some((rule) => rule.effect === 'deny' && matches(rule));
  return denied || (allows.length > 0 && !allows.some(matches));
}

export function channelRulesRefuse(rules: readonly FactRule[], chain: readonly string[] | null | undefined): boolean {
  const ofChannels = rules.filter(({ subjectType }) => subjectType === 'channel');
  if (chain === undefined || ofChannels.length === 0) return false;
  // An unknown parent never avoids a rule.
  return chain === null || refuses(ofChannels, chain);
}

/** `held` includes @everyone. */
export function roleRulesRefuse(rules: readonly FactRule[], held: readonly string[]): boolean {
  return refuses(
    rules.filter(({ subjectType }) => subjectType === 'role'),
    held,
  );
}
