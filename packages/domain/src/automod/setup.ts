import type { RolePort } from '@empirecommunity/bot-contracts';
import {
  type Authorizer,
  channelPermissions,
  type ConfigurationService,
  effectivePermissions,
  isStaffRole,
  type Outcome,
  requestFor,
  type Staff,
  VIEW_AND_SPEAK_PERMISSIONS,
} from '@empirecommunity/bot-core';
import {
  areRuleBansStopped,
  loadAlertDestination,
  loadHiddenChannelIds,
  loadServerRoles,
  type Pool,
  recordRuleBans,
} from '@empirecommunity/bot-db';

import type { ModerationService } from '../moderation/service.js';
import { type BaitFacts, baitProblem } from './bait.js';
import type { AutomodSettings, CountingRule } from './rules.js';

/**
 * What staff set up of automod (docs/contracts/messages.md, "Settings"). The settings are written by the core; here is
 * what it cannot check: who may set up which punishment, and whether a channel may be the bait.
 */

const MODULE = 'automod';
const CALL_MS = 10_000;

export interface AutomodPatch {
  readonly flood?: Partial<CountingRule>;
  readonly repeated?: Partial<CountingRule>;
  readonly bait?: Partial<AutomodSettings['bait']>;
  readonly exemptRoleIds?: readonly string[];
  readonly exemptChannelIds?: readonly string[];
}

export interface AutomodView {
  readonly revision: number;
  readonly settings: AutomodSettings;
  /** Those the server has now: a screen shows no other as chosen. */
  readonly roleIds: readonly string[];
  readonly channelIds: readonly string[];
  /** Roles no rule acts on because they are staff roles. */
  readonly staffRoleIds: readonly string[];
  readonly hiddenChannelIds: readonly string[];
  /** The bait channel while a channel select can show it: a text channel the server has. */
  readonly baitShown: string | null;
  readonly missingPermissions: readonly string[];
  readonly moderationOn: boolean;
  readonly messageContent: boolean;
  /** Automatic bans reached their limit, and mutes are given instead. */
  readonly bansStopped: boolean;
}

export interface AutomodSetupOptions {
  readonly pool: Pick<Pool, 'query'>;
  readonly configuration: Pick<ConfigurationService, 'isModuleEnabled' | 'viewSettings' | 'writeSettings'>;
  readonly authorize: Authorizer['authorize'];
  readonly resumeRuleBans: ModerationService['resumeRuleBans'];
  readonly channels: RolePort['channels'];
  readonly channelFacts: (
    guildId: string,
    channelId: string,
  ) => Promise<(BaitFacts & { readonly categoryId: string | null }) | null>;
  readonly missingPermissions: (guildId: string) => readonly string[];
  readonly botUserId: () => string | undefined;
  /** The keys of the sensitive capabilities of every installed module: a role granted one is a staff role. */
  readonly sensitive: readonly string[];
  readonly messageContent: boolean;
  readonly now?: () => number;
}

interface Asking {
  readonly guildId: string;
  readonly staff: Staff;
}

export interface AutomodSetup {
  view(request: Asking): Promise<Outcome<AutomodView>>;
  save(request: Asking & { revision: number; patch: AutomodPatch; confirmed?: boolean }): Promise<Outcome>;
  resumeBans(request: Asking): Promise<Outcome>;
}

const refuse = (code: string) => ({ ok: false, reasonKey: `automod.settings.errors.${code}` }) as const;

const same = (one: unknown, other: unknown) => JSON.stringify(one) === JSON.stringify(other);

/** The moderation capabilities a change asks of who makes it: nobody sets up a punishment they may not give. */
export function punishmentCapabilities(before: AutomodSettings, after: AutomodSettings): string[] {
  const needed = new Set<string>();
  for (const rule of ['flood', 'repeated'] as const) {
    const [was, is] = [before[rule], after[rule]];
    if (same(was, is) || is.action === 'delete') continue;
    if (is.level !== 'off' || is.action !== was.action) needed.add('moderation.mute');
  }
  const [was, is] = [before.bait, after.bait];
  if (!same(was, is) && (is.channelId !== null || is.action !== was.action || is.ban !== was.ban)) {
    needed.add('moderation.mute');
    if (is.action === 'ban') needed.add('moderation.ban');
  }
  // Taking an exemption away widens whom a ban of the bait reaches.
  const removed = (had: readonly string[], has: readonly string[]) => had.some((id) => !has.includes(id));
  const widened =
    removed(before.exemptRoleIds, after.exemptRoleIds) || removed(before.exemptChannelIds, after.exemptChannelIds);
  if (widened && is.channelId !== null && is.action === 'ban') needed.add('moderation.ban');
  return [...needed];
}

export function createAutomodSetup(options: AutomodSetupOptions): AutomodSetup {
  const { pool, configuration, authorize, sensitive, now = Date.now } = options;

  // The exemptions of roles and channels the server still has; all of them while it cannot be read.
  async function standing(guildId: string, settings: AutomodSettings): Promise<AutomodSettings> {
    const botId = options.botUserId();
    const server = botId === undefined ? null : await loadServerRoles(pool, guildId, botId, sensitive);
    if (!server) return settings;
    const channels = await options.channels(guildId, AbortSignal.timeout(CALL_MS));
    const exists = new Set([
      ...server.roles.map(({ roleId }) => roleId),
      ...channels.map(({ channelId }) => channelId),
      ...(await loadHiddenChannelIds(pool, guildId)),
    ]);
    return {
      ...settings,
      exemptRoleIds: settings.exemptRoleIds.filter((id) => exists.has(id)),
      exemptChannelIds: settings.exemptChannelIds.filter((id) => exists.has(id)),
    };
  }

  const stored = async ({ guildId, staff }: Asking) => {
    const found = await configuration.viewSettings({ guildId, moduleId: MODULE, staff });
    return found.ok ? { ...found, value: found.value as unknown as AutomodSettings } : found;
  };

  // Records who saved the ban and starts stopped bans again; a panel actor has no punishment to give yet.
  async function resume({ guildId, staff }: Asking): Promise<Outcome> {
    const { actor, interaction, channelId = null } = staff;
    if (actor.kind !== 'member') return { ok: false, reasonKey: 'errors.denied' };
    const asked = { guildId, channelId, actor, ...(interaction && { interaction }) };
    const resumed = await options.resumeRuleBans(asked);
    if (resumed.ok) return { ok: true };
    return { ok: false, reasonKey: resumed.error === 'not_allowed' ? resumed.reasonKey : 'errors.denied' };
  }

  /** Whether the list exempts the channel, by itself or by its category. */
  async function exempts(guildId: string, channelId: string, exempt: readonly string[]): Promise<boolean> {
    const category = (await options.channelFacts(guildId, channelId))?.categoryId ?? null;
    return exempt.some((id) => id === channelId || id === category);
  }

  /** Why the channel cannot be the bait, or null. */
  async function baitRefusal(
    guildId: string,
    channelId: string,
    settings: AutomodSettings,
    // Asked the first time only: the screen asks for a notice in the channel before the yes.
    quietDay: boolean,
  ): Promise<string | null> {
    const facts = await options.channelFacts(guildId, channelId);
    if (!facts) return 'not_text';
    const exempt = settings.exemptChannelIds;
    if (facts.categoryId !== null && exempt.includes(facts.categoryId)) return 'exempt';
    const alerts = await loadAlertDestination(pool, guildId);
    const context = {
      alertChannelId: alerts?.channelId ?? null,
      exemptChannelIds: exempt,
      choosing: true,
      ...(quietDay && { now: now() }),
    };
    return baitProblem(channelId, facts, context);
  }

  return {
    async view(request) {
      const current = await stored(request);
      if (!current.ok) return current;
      const { guildId } = request;
      const botId = options.botUserId();
      const server = botId === undefined ? null : await loadServerRoles(pool, guildId, botId, sensitive);
      if (!server || botId === undefined) return refuse('unavailable');
      const roles = new Map(server.roles.map((role) => [role.roleId, role]));
      const channels = await options.channels(guildId, AbortSignal.timeout(CALL_MS));
      const permissions = effectivePermissions(roles, guildId, server.botRoleIds);
      const bot = { guildId, userId: botId, roleIds: server.botRoleIds, permissions };
      const bait = current.value.bait.channelId;
      const shown = bait !== null && (await options.channelFacts(guildId, bait))?.type === 0 ? bait : null;
      // Discord hides some channels whole, and then only the mirror knows.
      const unseen = channels.filter(
        ({ overwrites }) => (channelPermissions(bot, overwrites) & VIEW_AND_SPEAK_PERMISSIONS.ViewChannel) === 0n,
      );
      const hidden = new Set([
        ...(await loadHiddenChannelIds(pool, guildId)),
        ...unseen.map(({ channelId }) => channelId),
      ]);
      return {
        ok: true,
        revision: current.revision,
        settings: current.value,
        roleIds: server.roles.map(({ roleId }) => roleId),
        channelIds: channels.map(({ channelId }) => channelId),
        // Those of an integration too: whoever holds one is staff all the same.
        staffRoleIds: server.roles
          .filter(({ roleId, permissions, granted }) => isStaffRole(guildId, roleId, permissions, granted))
          .map(({ roleId }) => roleId),
        hiddenChannelIds: [...hidden],
        baitShown: shown,
        missingPermissions: options.missingPermissions(guildId),
        moderationOn: await configuration.isModuleEnabled({ guildId, moduleId: 'moderation' }),
        messageContent: options.messageContent,
        bansStopped: await areRuleBansStopped(pool, guildId),
      };
    },

    async save({ revision, patch, confirmed = false, ...request }) {
      const current = await stored(request);
      if (!current.ok) return current;
      if (current.revision !== revision) return { ok: false, reasonKey: 'errors.stale_revision' };
      const { guildId, staff } = request;
      const before = current.value;
      const value: AutomodSettings = {
        flood: { ...before.flood, ...patch.flood },
        repeated: { ...before.repeated, ...patch.repeated },
        bait: { ...before.bait, ...patch.bait },
        exemptRoleIds: patch.exemptRoleIds ?? before.exemptRoleIds,
        exemptChannelIds: patch.exemptChannelIds ?? before.exemptChannelIds,
      };
      const narrowing = patch.exemptRoleIds !== undefined || patch.exemptChannelIds !== undefined;
      const needed = punishmentCapabilities(narrowing ? await standing(guildId, before) : before, value);
      for (const capability of needed) {
        const decision = await authorize(requestFor(guildId, staff, capability));
        if (!decision.allowed) return { ok: false, reasonKey: decision.reasonKey };
      }
      const { channelId } = value.bait;
      const moved = channelId !== before.bait.channelId;
      if (channelId !== null && (moved || patch.exemptChannelIds)) {
        // The quiet day is asked of a channel being chosen only.
        const problem = moved
          ? await baitRefusal(guildId, channelId, value, !confirmed)
          : (await exempts(guildId, channelId, value.exemptChannelIds))
            ? 'exempt'
            : null;
        if (problem) return refuse(`bait_${problem}`);
        if (moved && !confirmed) return refuse('confirm_bait');
      }
      // Who saved the ban is named in every alert of the rule, and saving it starts stopped bans again. Recorded only
      // when the ban itself was saved, and in one transaction with it.
      const savesBan = needed.includes('moderation.ban') && !same(before.bait, value.bait);
      const { actor } = staff;
      if (savesBan && actor.kind !== 'member') return { ok: false, reasonKey: 'errors.denied' };
      const audit = { guildId, actorKind: actor.kind, actorId: actor.userId, action: 'moderation.ban' };
      const written = await configuration.writeSettings({
        guildId,
        moduleId: MODULE,
        staff,
        revision,
        value,
        confirmed,
        ...(savesBan && { after: (client) => recordRuleBans(client, audit) }),
      });
      return written.ok ? { ok: true } : written;
    },

    resumeBans: resume,
  };
}
