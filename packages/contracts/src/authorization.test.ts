import { describe, expect, it } from 'vitest';

import type { AuthorizationRequest } from './authorization.js';

const member = { guildId: '1', actor: { kind: 'member', userId: '2' } } as const;
const panel = { guildId: '1', actor: { kind: 'panel', userId: '2' } } as const;

// The checks are compile errors: `pnpm typecheck` fails when one of the expected errors stops being one.
describe('AuthorizationRequest', () => {
  it('takes a capability, or public with the command, and nothing else', () => {
    const accepted: AuthorizationRequest[] = [
      { ...member, capability: 'lab.manage' },
      { ...member, public: true, command: 'lab.echo' },
      { ...panel, capability: 'lab.manage' },
      { guildId: '1', actor: { kind: 'system', origin: 'lab.expiry' }, capability: 'lab.manage' },
    ];
    const refused: AuthorizationRequest[] = [
      // @ts-expect-error neither a capability nor public
      { ...member, command: 'lab.echo' },
      // @ts-expect-error both at once
      { ...member, command: 'lab.echo', capability: 'lab.manage', public: true },
      // @ts-expect-error public names the command whose rules apply
      { ...member, public: true },
      // @ts-expect-error only a member's interaction can be public
      { ...panel, public: true, command: 'lab.echo' },
    ];

    expect(accepted.length + refused.length).toBe(8);
  });
});
