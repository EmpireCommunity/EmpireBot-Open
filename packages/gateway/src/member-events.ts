import type { MemberArrival, MemberDeparture } from '@empirecommunity/bot-contracts';
import { errorSummary, type Logger } from '@empirecommunity/bot-core';

import type { GatewayPorts } from './ports.js';
import type { InstalledModule } from './registry.js';

/** Hands what the mirror saw of members and roles to the modules that are on in that server. */

export interface MemberEvents {
  arrived(guildId: string, arrivals: readonly MemberArrival[]): void;
  left(guildId: string, departure: MemberDeparture): void;
  roleChanged(guildId: string): void;
  stop(): Promise<void>;
}

export function createMemberEvents(
  modules: readonly InstalledModule[],
  isModuleEnabled: GatewayPorts['isModuleEnabled'],
  logger: Logger,
): MemberEvents {
  const handlers = modules.flatMap(({ manifest, bot }) =>
    bot?.members ? [{ moduleId: manifest.id, members: bot.members }] : [],
  );
  const running = new Set<Promise<void>>();
  // Servers whose roles are being looked at, each with whether another change came meanwhile.
  const lookingAt = new Map<string, boolean>();
  let stopped = false;

  const each = (guildId: string, handle: (members: (typeof handlers)[number]['members']) => Promise<void> | undefined) => {
    const started = handlers.map(({ moduleId, members }) => {
      const work = isModuleEnabled({ guildId, moduleId })
        .then((enabled) => (enabled ? handle(members) : undefined))
        .catch((error: unknown) => {
          logger.error('members.handler_failed', { guildId, module: moduleId, ...errorSummary(error) });
        })
        .finally(() => running.delete(work));
      running.add(work);
      return work;
    });
    return Promise.all(started);
  };

  // One look per server at a time and one waiting: many roles reordered at once would read them all together.
  const roleChanged = (guildId: string) => {
    if (lookingAt.has(guildId)) return void lookingAt.set(guildId, true);
    lookingAt.set(guildId, false);
    void each(guildId, (members) => members.rolesChanged?.(guildId)).then(() => {
      const again = lookingAt.get(guildId);
      lookingAt.delete(guildId);
      if (again && !stopped) roleChanged(guildId);
    });
  };

  return {
    arrived: (guildId, arrivals) => void each(guildId, (members) => members.arrived?.(guildId, arrivals)),
    left: (guildId, departure) => void each(guildId, (members) => members.left?.(guildId, departure)),
    roleChanged,
    async stop() {
      stopped = true;
      await Promise.all([...running]);
      await Promise.all(handlers.map(({ members }) => members.stop?.()));
    },
  };
}
