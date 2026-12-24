import type {
  MemberArrival,
  MemberDeparture,
} from "@empirecommunity/bot-contracts";
import { errorSummary, type Logger } from "@empirecommunity/bot-core";

import type { GatewayPorts } from "./ports.js";
import type { InstalledModule } from "./registry.js";

/** Hands what the mirror saw of members and roles to the modules that are on in that server. */

export interface MemberEvents {
  arrived(guildId: string, arrivals: readonly MemberArrival[]): void;
  left(guildId: string, departure: MemberDeparture): void;
  roleChanged(guildId: string): void;
  stop(): Promise<void>;
}

export function createMemberEvents(
  modules: readonly InstalledModule[],
  isModuleEnabled: GatewayPorts["isModuleEnabled"],
  logger: Logger,
): MemberEvents {
  const handlers = modules.flatMap(({ manifest, bot }) =>
    bot?.members ? [{ moduleId: manifest.id, members: bot.members }] : [],
  );
  const running = new Set<Promise<void>>();

  const each = (
    guildId: string,
    handle: (
      members: (typeof handlers)[number]["members"],
    ) => Promise<void> | undefined,
  ) => {
    for (const { moduleId, members } of handlers) {
      const work = isModuleEnabled({ guildId, moduleId })
        .then((enabled) => (enabled ? handle(members) : undefined))
        .catch((error: unknown) => {
          logger.error("members.handler_failed", {
            guildId,
            module: moduleId,
            ...errorSummary(error),
          });
        })
        .finally(() => running.delete(work));
      running.add(work);
    }
  };

  return {
    arrived: (guildId, arrivals) =>
      each(guildId, (members) => members.arrived?.(guildId, arrivals)),
    left: (guildId, departure) =>
      each(guildId, (members) => members.left?.(guildId, departure)),
    roleChanged: (guildId) =>
      each(guildId, (members) => members.rolesChanged?.(guildId)),
    async stop() {
      await Promise.all([...running]);
      await Promise.all(handlers.map(({ members }) => members.stop?.()));
    },
  };
}
