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

  it('looks at the roles of a server once at a time, with one more look waiting', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let looks = 0;
    const members = {
      rolesChanged: async () => {
        looks += 1;
        await held;
      },
    };
    const module = { manifest: { id: 'roles' }, bot: { moduleId: 'roles', members } } as unknown as InstalledModule;
    const events = createMemberEvents([module], async () => true, recordingLogger().logger);

    for (let at = 0; at < 30; at += 1) events.roleChanged(GUILD);
    await Promise.resolve();
    expect(looks).toBe(1);
    release();
    await vi.waitFor(() => expect(looks).toBe(2));
    await events.stop();

    expect(looks).toBe(2);
  });
});
