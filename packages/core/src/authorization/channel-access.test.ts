import { describe, expect, it } from 'vitest';

import { opensMoreThan } from './channel-access.js';
import { VIEW_AND_SPEAK_PERMISSIONS } from './permissions.js';

const GUILD = '1300000000000000001';
const ROLE = '1300000000000000002';
const { ViewChannel, SendMessages } = VIEW_AND_SPEAK_PERMISSIONS;
const holder = { guildId: GUILD, userId: '1300000000000000003', roleIds: [], permissions: SendMessages };

describe('what a role opens', () => {
  it('is more than a member has who does not see the channel, whatever they may do elsewhere', () => {
    const channel = {
      channelId: '1300000000000000004',
      overwrites: [
        { id: GUILD, type: 'role', allow: '0', deny: String(ViewChannel) },
        { id: ROLE, type: 'role', allow: String(SendMessages), deny: '0' },
      ],
    } as const;

    expect(opensMoreThan(holder, ROLE, [channel])).toBe(true);
  });
});
