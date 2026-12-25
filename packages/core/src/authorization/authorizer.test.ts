import { describe, expect, it } from 'vitest';

import { createAuthorizer } from './authorizer.js';

const GUILD = '1300000000000000001';
const MEMBER = '1300000000000000002';

describe('who is staff while the mirror is not fresh', () => {
  it('is everyone, said once per server and counted until it is fresh again', async () => {
    let mirrorStale = true;
    const said: unknown[] = [];
    const facts = () => ({ ownerId: '1', roleIds: [], roles: [], grantedRoleIds: [], suspended: false, mirrorStale });
    const keep = (event: string, fields?: object) => void said.push([event, fields]);
    const authorizer = createAuthorizer({
      pool: { query: async () => ({ rows: [facts()] }) } as never,
      manifests: [],
      requireTwoFactor: false,
      botUserId: () => undefined,
      logger: { debug: keep, info: keep, warn: keep, error: keep, fatal: keep },
    });

    const stale = [await authorizer.isStaff(GUILD, MEMBER), await authorizer.isStaff(GUILD, MEMBER)];
    mirrorStale = false;
    const fresh = await authorizer.isStaff(GUILD, MEMBER);
    await authorizer.close();

    expect([stale, fresh]).toEqual([[true, true], false]);
    expect(said).toEqual([
      ['permissions.mirror_stale', { guildId: GUILD }],
      ['permissions.mirror_fresh', { guildId: GUILD, spared: 2 }],
    ]);
  });
});
