import type { Authorize } from '@empirecommunity/bot-contracts';
import { isMemberBlocked, type Pool, removeMemberBlock, saveMemberBlock } from '@empirecommunity/bot-db';

import { auditOf, type Outcome, refuse, requestFor, type Staff } from './staff.js';

/** Blocking a member from the bot (docs/contracts/permissions.md, "Blocked members"). */

const BLOCK = 'core.members.block';
const MAX_REASON = 512;
// Control characters other than line breaks: PostgreSQL does not store NUL.
const CONTROL = /[^\P{Cc}\n\r]/u;

export interface BlockRequest {
  readonly guildId: string;
  readonly userId: string;
  readonly reason: string;
  readonly expiresAt?: Date | null;
  readonly staff: Staff;
}

export interface BlockService {
  isBlocked(query: { readonly guildId: string; readonly userId: string }): Promise<boolean>;
  block(request: BlockRequest): Promise<Outcome>;
  unblock(request: Pick<BlockRequest, 'guildId' | 'userId' | 'staff'>): Promise<Outcome>;
}

export function createBlockService(deps: {
  readonly pool: Pool;
  readonly authorize: Authorize;
  readonly now?: () => Date;
}): BlockService {
  const { pool, authorize, now = () => new Date() } = deps;
  return {
    isBlocked: ({ guildId, userId }) => isMemberBlocked(pool, guildId, userId),

    async block({ guildId, userId, reason, expiresAt = null, staff }) {
      const text = reason.trim();
      const past = expiresAt !== null && !(expiresAt.getTime() > now().getTime());
      // PostgreSQL does not store half of a character either.
      const unstorable = CONTROL.test(text) || !text.isWellFormed();
      if (text.length === 0 || text.length > MAX_REASON || unstorable || past) return refuse('invalid_input');
      // Refuses the actor, the owner, the bot and anyone not below both.
      const decision = await authorize(requestFor(guildId, staff, BLOCK, { userId }));
      if (!decision.allowed) return { ok: false, reasonKey: decision.reasonKey };
      await saveMemberBlock(pool, auditOf(guildId, staff, BLOCK), { userId, reason: text, expiresAt });
      return { ok: true };
    },

    async unblock({ guildId, userId, staff }) {
      const decision = await authorize(requestFor(guildId, staff, BLOCK, { userId }));
      if (!decision.allowed) return { ok: false, reasonKey: decision.reasonKey };
      const removed = await removeMemberBlock(pool, auditOf(guildId, staff, BLOCK), userId);
      return removed ? { ok: true } : refuse('not_blocked');
    },
  };
}
