import {
  loadAlertDestination,
  loadUnannouncedSuspensions,
  markSuspensionAnnounced,
  type PendingSuspension,
  type Pool,
} from '@empirecommunity/bot-db';

import { errorSummary, type Logger } from '../logger.js';
import type { AlertLine } from './classify.js';

/**
 * The alert of a suspension, apart from the volume of the other alerts (docs/contracts/moderation.md, "Alert"): in the
 * staff alert channel and to the owner by direct message. It is tried once per alert window until the owner's arrives,
 * or Discord refuses theirs and the channel's arrived.
 */

export type Posted = 'sent' | 'refused' | 'failed';

export interface SuspensionAlertOptions {
  readonly pool: Pool;
  readonly logger: Logger;
  readonly windowMinutes: number;
  readonly now?: () => number;
  /** One line to the channel or to the owner. Never rejects. */
  readonly send: (guildId: string, to: { channelId: string } | { ownerId: string }, line: AlertLine) => Promise<Posted>;
}

interface Attempt {
  nextAt: number;
  channelTold: boolean;
}

export function createSuspensionAlerts(options: SuspensionAlertOptions): () => Promise<void> {
  const { pool, logger, windowMinutes, now = Date.now, send } = options;
  // Kept in memory: after a restart a suspension that is not done is posted again, in the channel too.
  let attempts = new Map<string, Attempt>();

  // The owner is never suspended, and neither is whoever holds a row of a refusal as owner.
  const lineOf = ({ userId, ownerId, suspends }: PendingSuspension): AlertLine => ({
    key: `core.alerts.${suspends && userId !== ownerId ? 'suspended' : 'ownerLimited'}`,
    params: { member: userId },
  });

  async function announce(pending: PendingSuspension, attempt: Attempt): Promise<void> {
    const { guildId, ownerId } = pending;
    const line = lineOf(pending);
    const channelId = (await loadAlertDestination(pool, guildId))?.channelId ?? null;
    if (channelId !== null && !attempt.channelTold) {
      attempt.channelTold = (await send(guildId, { channelId }, line)) === 'sent';
    }
    const owner = await send(guildId, { ownerId }, line);
    if (owner === 'sent' || (owner === 'refused' && attempt.channelTold)) await markSuspensionAnnounced(pool, pending);
  }

  return async () => {
    const waiting = await loadUnannouncedSuspensions(pool);
    const kept = new Map<string, Attempt>();
    for (const pending of waiting) {
      const key = `${pending.guildId}:${pending.userId}:${pending.suspendedAt}`;
      const attempt = attempts.get(key) ?? { nextAt: 0, channelTold: false };
      kept.set(key, attempt);
      const time = now();
      if (time < attempt.nextAt) continue;
      attempt.nextAt = time + windowMinutes * 60_000;
      try {
        await announce(pending, attempt);
      } catch (error) {
        logger.warn('alerts.failed', { guildId: pending.guildId, ...errorSummary(error) });
      }
    }
    attempts = kept;
  };
}
