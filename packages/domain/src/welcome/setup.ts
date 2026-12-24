import type { RolePort } from "@empirecommunity/bot-contracts";
import type {
  ConfigurationService,
  Outcome,
  Staff,
} from "@empirecommunity/bot-core";
import { loadServerRoles, type Pool } from "@empirecommunity/bot-db";

import { refusedToPost } from "../channel-post.js";
import type { Greeting, WelcomeSettings } from "./greeter.js";

/** What staff set up of welcome and farewell. The settings are written by the core. */

const MODULE = "welcome";
/** How long the channels may take to be read. */
const CALL_MS = 10_000;

export interface WelcomeView {
  readonly revision: number;
  readonly settings: WelcomeSettings;
  /** Those the bot can view now: a screen shows no other as chosen. */
  readonly channelIds: readonly string[];
}

export interface WelcomeSetupOptions {
  readonly pool: Pick<Pool, "query">;
  readonly configuration: Pick<
    ConfigurationService,
    "viewSettings" | "writeSettings"
  >;
  readonly channels: RolePort["channels"];
  readonly botUserId: () => string | undefined;
}

interface Asking {
  readonly guildId: string;
  readonly staff: Staff;
}

export interface WelcomeSetup {
  view(request: Asking): Promise<Outcome<WelcomeView>>;
  /** A channel or a text of one greeting. Without `revision`, over what is stored now: a modal carries none. */
  save(
    request: Asking & {
      readonly greeting: Greeting;
      readonly channelId?: string | null;
      readonly text?: string | null;
      readonly revision?: number;
    },
  ): Promise<Outcome>;
}

const refuse = (code: string) =>
  ({ ok: false, reasonKey: `welcome.settings.errors.${code}` }) as const;

// Discord writes a masked link as [text](address): nothing else has a "](".
const MASKED_LINK = /\]\(/;

export function createWelcomeSetup(options: WelcomeSetupOptions): WelcomeSetup {
  const { pool, configuration } = options;

  const stored = async ({ guildId, staff }: Asking) => {
    const found = await configuration.viewSettings({
      guildId,
      moduleId: MODULE,
      staff,
    });
    return found.ok
      ? { ...found, value: found.value as unknown as WelcomeSettings }
      : found;
  };
  const channelsOf = (guildId: string) =>
    options.channels(guildId, AbortSignal.timeout(CALL_MS));

  // Whoever chooses the channel, or writes what is posted there, must be able to write there.
  async function mayPost(
    { guildId, staff }: Asking,
    channelId: string,
  ): Promise<Outcome> {
    const botId = options.botUserId();
    const server =
      botId === undefined
        ? null
        : await loadServerRoles(pool, guildId, botId, []);
    if (!server || botId === undefined) return refuse("unavailable");
    const refused = refusedToPost(
      server,
      guildId,
      botId,
      staff,
      await channelsOf(guildId),
      channelId,
    );
    return refused ? refuse(refused) : { ok: true };
  }

  return {
    async view(request) {
      const current = await stored(request);
      if (!current.ok) return current;
      const channelIds = (await channelsOf(request.guildId)).map(
        ({ channelId }) => channelId,
      );
      return {
        ok: true,
        revision: current.revision,
        settings: current.value,
        channelIds,
      };
    },

    async save({ greeting, channelId, text, revision, ...request }) {
      const current = await stored(request);
      if (!current.ok) return current;
      if (revision !== undefined && current.revision !== revision) {
        return { ok: false, reasonKey: "errors.stale_revision" };
      }
      if (text && MASKED_LINK.test(text)) return refuse("maskedLink");
      const value: WelcomeSettings = {
        ...current.value,
        ...(channelId !== undefined && { [`${greeting}ChannelId`]: channelId }),
        ...(text !== undefined && { [`${greeting}Text`]: text }),
      };
      const posted = value[`${greeting}ChannelId`];
      // Taking the channel away posts nothing, so it asks for no right there.
      if (posted !== null) {
        const allowed = await mayPost(request, posted);
        if (!allowed.ok) return allowed;
      }
      return configuration.writeSettings({
        ...request,
        moduleId: MODULE,
        revision: current.revision,
        value,
      });
    },
  };
}
