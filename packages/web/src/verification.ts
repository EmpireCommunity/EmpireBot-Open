import type { ModuleManifest } from '@empirecommunity/bot-contracts';
import { errorSummary, holdsStaffCapability, type Logger, type Secret } from '@empirecommunity/bot-core';
import { type Pool, recordStaffVerification, removeStaffVerification } from '@empirecommunity/bot-db';

import { DISCORD_ISSUER, type DiscordFailure, type DiscordLogin } from './discord.js';
import { createUsedFlows, readFlow, sameState } from './flow.js';
import { type Client, createLimits, createPause } from './limits.js';
import type { Result } from './pages.js';

/** The callback of a sign-in, in the order of docs/contracts/panel.md, "Flow". Only ids and codes are logged. */

export interface VerificationOptions {
  readonly pool: Pool;
  /** The core's and those of every installed module. */
  readonly manifests: readonly ModuleManifest[];
  readonly sessionKey: Secret;
  readonly logger: Logger;
  readonly discord: DiscordLogin;
  /** False keeps the person's authorization at Discord: the token is only dropped. */
  readonly revokeTokens: boolean;
  readonly clock: () => number;
  readonly limits: ReturnType<typeof createLimits>;
  /** Told of each sign-in refused for going over a limit. */
  readonly limited: () => void;
}

export interface Callback {
  readonly query: URLSearchParams;
  /** The flow value the browser sent, if exactly one. */
  readonly cookie: string | undefined;
  /** Whose request it is, for the limit on exchanges. */
  readonly from: Client;
}

export interface Finished {
  readonly result: Result;
  /** The state matched: the flow is over for this browser. */
  readonly endFlow: boolean;
  /** Seconds, with `tooMany`. */
  readonly retryAfter?: number;
}

type InvalidCause = 'query' | 'cookie' | 'state' | 'issuer' | 'code' | 'used' | 'grant';

export function createVerification(options: VerificationOptions) {
  const { pool, manifests, sessionKey, logger, discord, revokeTokens, clock, limits, limited } = options;
  const used = createUsedFlows();
  const pause = createPause();
  // Any 429 of Discord stops the calls but revocations: they count towards a block of the whole address.
  const heed = ({ status, retryAfterSeconds }: DiscordFailure) => {
    if (status === 429) pause.start(retryAfterSeconds, clock());
  };

  const invalid = (cause: InvalidCause, endFlow: boolean): Finished => {
    logger.info('verify.invalid_flow', { cause });
    return { result: 'invalid', endFlow };
  };

  const discordError = (step: 'token' | 'user', failure: DiscordFailure) => {
    heed(failure);
    const { status } = failure;
    logger.warn('verify.discord_error', { step, ...(status !== undefined && { status }) });
  };

  // Tried once more when it fails. It never changes what the person is told.
  const revoke = async (token: Secret) => {
    if (!revokeTokens) return;
    let answer = await discord.revokeToken(token);
    if (!answer.ok) answer = await discord.revokeToken(token);
    if (answer.ok) return;
    heed(answer);
    logger.warn('verify.revoke_failed', { ...(answer.status && { status: answer.status }) });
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
    // Another sign-in may have been told to wait while this one was exchanging.
    if (pause.left(clock()) > 0) return 'discordUnavailable';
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
    // Whatever happens next, the token is revoked, unless turned off, and kept nowhere.
    try {
      return { result: await judge(exchange.token), endFlow: true };
    } finally {
      await revoke(exchange.token);
    }
  }

  return {
    async finish({ query, cookie, from }: Callback): Promise<Finished> {
      if (query.has('error')) return { result: 'cancelled', endFlow: false };
      const now = clock();
      const flow = cookie === undefined ? null : readFlow(sessionKey, cookie, now);
      if (!flow) return invalid('cookie', false);
      if (!sameState(flow, query.get('state') ?? '')) return invalid('state', false);
      if (query.get('iss') !== DISCORD_ISSUER) return invalid('issuer', true);
      const code = query.get('code') ?? '';
      if (code === '') return invalid('code', true);
      if (used.has(flow)) return invalid('used', true);
      if (pause.left(now) > 0) return { result: 'discordUnavailable', endFlow: true };
      const wait = limits.exchange(from, now);
      if (wait > 0) {
        limited();
        return { result: 'tooMany', endFlow: true, retryAfter: wait };
      }
      // Before the exchange and with nothing awaited since the check, so that two callbacks at once make one.
      used.take(flow, now);
      try {
        return await signIn(code, flow.verifier);
      } catch (error) {
        return { result: failedAt('callback', error), endFlow: true };
      } finally {
        limits.done();
      }
    },
  };
}
