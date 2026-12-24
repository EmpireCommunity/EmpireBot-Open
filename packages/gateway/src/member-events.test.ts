import { describe, expect, it, vi } from 'vitest';

import { createMemberEvents } from './member-events.js';
import type { InstalledModule } from './registry.js';
import { recordingLogger } from './testkit/discord.testkit.js';

const GUILD = '1300000000000000001';

describe('member events', () => {
  it('reach a module only where it is on, and a handler that fails stops nothing', async () => {
    const members = {
      arrived: vi.fn(async () => {
        throw new Error('down');
      }),
      rolesChanged: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
    };
    const module = { manifest: { id: 'roles' }, bot: { moduleId: 'roles', members } } as unknown as InstalledModule;
    const { logger, entries } = recordingLogger();
    let enabled = false;
    const events = createMemberEvents([module], async () => enabled, logger);

    events.roleChanged(GUILD);
    events.arrived(GUILD, []);
    await events.stop();
    expect([members.arrived.mock.calls, members.rolesChanged.mock.calls]).toEqual([[], []]);

    enabled = true;
    events.roleChanged(GUILD);
    events.arrived(GUILD, []);
    await events.stop();

    expect(members.rolesChanged).toHaveBeenCalledWith(GUILD);
    expect(entries.map(({ event }) => event)).toEqual(['members.handler_failed']);
    expect(members.stop).toHaveBeenCalledTimes(2);
  });
});
