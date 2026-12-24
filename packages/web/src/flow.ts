import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import type { Secret } from '@empirecommunity/bot-core';

/**
 * One sign-in in progress (docs/contracts/panel.md, "Flow"). Only the flow value is kept, in a cookie of the browser:
 * what Discord must send back and the PKCE verifier are derived from it with the session key.
 */

export const FLOW_LIFETIME_SECONDS = 600;

// Nothing else may derive with these, the panel included.
const STATE_LABEL = 'empirebot/verify/state/v1';
const PKCE_LABEL = 'empirebot/verify/pkce/v1';

const VALUE = /^v1\.([0-9]{1,12})\.([A-Za-z0-9_-]{43})$/;

export interface Flow {
  readonly value: string;
  readonly nonce: string;
  /** In milliseconds. */
  readonly expiresAt: number;
  readonly state: string;
  readonly verifier: string;
  readonly challenge: string;
}

function derive(key: Secret, label: string, value: string): string {
  return createHmac('sha256', key.reveal()).update(`${label}\0${value}`).digest('base64url');
}

function flowOf(key: Secret, value: string, expiry: number, nonce: string): Flow {
  const verifier = derive(key, PKCE_LABEL, value);
  return {
    value,
    nonce,
    expiresAt: expiry * 1000,
    state: derive(key, STATE_LABEL, value),
    verifier,
    challenge: createHash('sha256').update(verifier).digest('base64url'),
  };
}

export function startFlow(key: Secret, now: number): Flow {
  const expiry = Math.floor(now / 1000) + FLOW_LIFETIME_SECONDS;
  const nonce = randomBytes(32).toString('base64url');
  return flowOf(key, `v1.${expiry}.${nonce}`, expiry, nonce);
}

/** Null when the value is not one, or has expired. It proves nothing until the state matches. */
export function readFlow(key: Secret, value: string, now: number): Flow | null {
  const match = VALUE.exec(value);
  if (!match) return null;
  const [, expiry = '', nonce = ''] = match;
  const flow = flowOf(key, value, Number(expiry), nonce);
  return flow.expiresAt > now ? flow : null;
}

export function sameState(flow: Flow, state: string): boolean {
  const expected = Buffer.from(flow.state);
  const given = Buffer.from(state);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** A flow is used once: its nonce is remembered, in memory, until it expires. */
export function createUsedFlows() {
  const used = new Map<string, number>();
  return {
    has: ({ nonce }: Flow): boolean => used.has(nonce),
    /** False when this flow was used before. */
    take({ nonce, expiresAt }: Flow, now: number): boolean {
      // In order of insertion, which is near enough the order of expiry.
      for (const [other, expiry] of used) {
        if (expiry > now) break;
        used.delete(other);
      }
      if (used.has(nonce)) return false;
      used.set(nonce, expiresAt);
      return true;
    },
  };
}
