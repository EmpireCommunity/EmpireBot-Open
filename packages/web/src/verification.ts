import type { ModuleManifest } from '@empirecommunity/bot-contracts';
import { errorSummary, holdsStaffCapability, type Logger, type Secret } from '@empirecommunity/bot-core';
import { type Pool, recordStaffVerification, removeStaffVerification } from '@empirecommunity/bot-db';

import { DISCORD_ISSUER, type DiscordFailure, type DiscordLogin } from './discord.js';
import { createUsedFlows, readFlow, sameState } from './flow.js';
import type { Result } from './pages.js';

/** The callback of a sign-in, in the order of docs/contracts/panel.md, "Flow". Only ids and codes are logged. */

export interface VerificationOptions {
  readonly pool: Pool;
  /** The core's and those of every installed module. */
  readonly manifests: readonly ModuleManifest[];
  readonly sessionKey: Secret;
  readonly logger: Logger;
  readonly discord: DiscordLogin;
  readonly clock: () => number;
}

export interface Callback {
  readonly query: URLSearchParams;
  /** The flow value the browser sent, if exactly one. */
  readonly cookie: string | undefined;
}

export interface Finished {
  readonly result: Result;
  /** The state matched: the flow is over for this browser. */
  readonly endFlow: boolean;
}

type InvalidCause = 'query' | 'cookie' | 'state' | 'issuer' | 'code' | 'used' | 'grant';

export function createVerification(options: VerificationOptions) {
  const { pool, manifests, sessionKey, logger, discord, clock } = options;
  const used = createUsedFlows();

  const invalid = (cause: InvalidCause, endFlow: boolean): Finished => {
    logger.info('verify.invalid_flow', { cause });
    return { result: 'invalid', endFlow };
  };

  const discordError = (step: 'token' | 'user', { status }: DiscordFailure) =>
    logger.warn('verify.discord_error', { step, ...(status !== undefined && { status }) });

  // Tried once more when it fails. It never changes what the person is told.
  const revoke = async (token: Secret) => {
    let answer = await discord.revokeToken(token);
    if (!answer.ok) answer = await discord.revokeToken(token);
    if (!answer.ok) logger.warn('verify.revoke_failed', { ...(answer.status && { status: answer.status }) });
  };

  const failedAt = (step: string, error: unknown): Result => {
    logger.error('verify.failed', { step, ...errorSummary(error) });
    return 'failed';
  };

  const refuse = (userId: string, cause: string, result: Result): Result => {
    logger.info('verify.refused', { userId, cause });
    return result;
  };

  // Only ever for the id Discord returned for this token.
  async function judge(token: Secret): Promise<Result> {
    const user = await discord.currentUser(token);
    if (!user.ok) {
      discordError('user', user);
      return 'discordUnavailable';
    }
    const { id: userId, mfaEnabled } = user;
    let step = 'remove';
    try {
      if (!mfaEnabled) {
        if (await removeStaffVerification(pool, userId)) logger.info('verify.removed', { userId });
        return refuse(userId, 'two_factor_off', 'twoFactorOff');
      }
      step = 'eligibility';
      const holding = await holdsStaffCapability({ pool, manifests }, userId);
      if (holding === 'not_held') return refuse(userId, 'not_eligible', 'notEligible');
      if (holding === 'try_later') return refuse(userId, 'mirror_not_fresh', 'syncing');
      step = 'record';
      await recordStaffVerification(pool, userId);
      logger.info('verify.recorded', { userId });
      return 'recorded';
    } catch (error) {
      return failedAt(step, error);
    }
  }

  async function signIn(code: string, verifier: string): Promise<Finished> {
    const exchange = await discord.exchangeCode(code, verifier);
    if (!exchange.ok) {
      if (exchange.token) await revoke(exchange.token);
      if (exchange.failure === 'invalid_grant') return invalid('grant', true);
      discordError('token', exchange);
      return { result: exchange.failure === 'client_refused' ? 'failed' : 'discordUnavailable', endFlow: true };
    }
    // Whatever happens next, the token is revoked and kept nowhere.
    try {
      return { result: await judge(exchange.token), endFlow: true };
    } finally {
      await revoke(exchange.token);
    }
  }

  return {
    async finish({ query, cookie }: Callback): Promise<Finished> {
      if (query.has('error')) return { result: 'cancelled', endFlow: false };
      const now = clock();
      const flow = cookie === undefined ? null : readFlow(sessionKey, cookie, now);
      if (!flow) return invalid('cookie', false);
      if (!sameState(flow, query.get('state') ?? '')) return invalid('state', false);
      if (query.get('iss') !== DISCORD_ISSUER) return invalid('issuer', true);
      const code = query.get('code') ?? '';
      if (code === '') return invalid('code', true);
      // Before the exchange, so that two callbacks at once make one.
      if (!used.take(flow, now)) return invalid('used', true);
      try {
        return await signIn(code, flow.verifier);
      } catch (error) {
        return { result: failedAt('callback', error), endFlow: true };
      }
    },
  };
}
