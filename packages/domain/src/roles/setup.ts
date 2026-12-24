import type { RolePort } from '@empirecommunity/bot-contracts';
import {
  type AlertService,
  type ConfigurationService,
  DANGEROUS_PERMISSIONS,
  effectivePermissions,
  errorSummary,
  highestPosition,
  type Logger,
  type Outcome,
  STAFF_PERMISSIONS,
  type Staff,
  VIEW_AND_SPEAK_PERMISSIONS,
} from '@empirecommunity/bot-core';
import { loadServerRoles, type Pool, type ServerRoles } from '@empirecommunity/bot-db';

import { type Channels, factsOf, inChannel, refusedToPost, speaks } from '../channel-post.js';

/**
 * What staff set up of joining and roles, and what the screen warns about (docs/contracts/joining-roles.md,
 * "Features" and "Permissions and intents"). The settings are written by the core, which checks every role added.
 */

const MODULE = 'roles';
/** How long a read or a post may take. */
const CALL_MS = 10_000;
/** Staff roles named in one alert. */
const STAFF_ROLES_NAMED = 20;
const { ViewChannel } = VIEW_AND_SPEAK_PERMISSIONS;

export interface Panel {
  readonly id: string;
  readonly channelId: string | null;
  readonly roleIds: readonly string[];
  readonly menu: boolean;
  readonly exclusive: boolean;
}

export interface RolesSettings {
  readonly joinRoleIds: readonly string[];
  readonly verificationRoleId: string | null;
  readonly verificationChannelId: string | null;
  readonly verificationMessageId: string | null;
  readonly minAccountAgeDays: number;
  readonly raidPause: boolean;
  readonly joinRolesSince: string | null;
  readonly panels: readonly Panel[];
  readonly panelMessageIds: Readonly<Record<string, string>>;
  readonly panelRoleIds: readonly string[];
}

export type RolesPatch = Partial<
  Pick<
    RolesSettings,
    'joinRoleIds' | 'verificationRoleId' | 'verificationChannelId' | 'minAccountAgeDays' | 'raidPause' | 'panels'
  >
>;

export type RoleWarning =
  /** The bot lacks Manage Roles, or cannot write in the verification channel. */
  | { readonly code: 'noManageRoles' | 'noChannel' }
  /** A chosen role the bot cannot give, or a staff role the bot's token would reach. */
  | { readonly code: 'roleAbove' | 'staffBelow'; readonly roleId: string }
  /** Everyone already sees channels, which verification therefore does not protect. */
  | { readonly code: 'openServer' };

export interface RolesView {
  readonly revision: number;
  readonly settings: RolesSettings;
  readonly warnings: readonly RoleWarning[];
  /** Those the server and the bot's view of it have now: a screen shows no other as chosen. */
  readonly roleIds: readonly string[];
  readonly channelIds: readonly string[];
  /** The channels each chosen role opens. */
  readonly opens: readonly { readonly roleId: string; readonly channelId: string }[];
}

export interface RoleSetupOptions {
  readonly pool: Pick<Pool, 'query'>;
  readonly configuration: Pick<
    ConfigurationService,
    'isModuleEnabled' | 'readSettings' | 'viewSettings' | 'writeSettings'
  >;
  readonly channels: RolePort['channels'];
  readonly botUserId: () => string | undefined;
  /** Posts the message with the verification button and answers with its id. */
  readonly post: (guildId: string, channelId: string, signal: AbortSignal) => Promise<string>;
  /** Posts the message of a panel and answers with its id. */
  readonly postPanel: (guildId: string, channelId: string, shown: ShownPanel, signal: AbortSignal) => Promise<string>;
  readonly alerts: Pick<AlertService, 'tell'>;
  /** The keys of the sensitive capabilities of every installed module: a role granted one is a staff role. */
  readonly sensitive: readonly string[];
  readonly logger: Logger;
  readonly now?: () => number;
}

interface Asking {
  readonly guildId: string;
  readonly staff: Staff;
}

/** A panel with the names of those of its roles the server still has. */
export interface ShownPanel {
  readonly panel: Panel;
  readonly roles: readonly { readonly roleId: string; readonly name: string }[];
  /** The message posted for it; absent while it is being posted. */
  readonly messageId?: string | undefined;
}

export interface Viewer {
  readonly userId: string;
  readonly roleIds: readonly string[];
}

export interface RoleSetup {
  /** The posted panels in a channel this member can view, as their message would offer. None while the module is off. */
  panels(guildId: string, viewer: Viewer): Promise<readonly ShownPanel[]>;
  view(request: Asking): Promise<Outcome<RolesView>>;
  save(request: Asking & { revision: number; patch: RolesPatch; confirmed?: boolean }): Promise<Outcome>;
  /** Posts the verification message, or a panel's, again: what was on an earlier one then does nothing. */
  post(request: Asking & { panelId?: string }): Promise<Outcome>;
  /** Tells staff, once each, of a staff role that is now below the bot's. */
  rolesChanged(guildId: string): Promise<void>;
}

const refuse = (code: string) => ({ ok: false, reasonKey: `roles.settings.errors.${code}` }) as const;

const managesRoles = (server: ServerRoles, guildId: string) =>
  (effectivePermissions(factsOf(server), guildId, server.botRoleIds) & DANGEROUS_PERMISSIONS.ManageRoles) !== 0n;

export async function botManagesRoles(
  pool: Pick<Pool, 'query'>,
  guildId: string,
  botUserId: string | undefined,
): Promise<boolean> {
  if (botUserId === undefined) return false;
  const server = await loadServerRoles(pool, guildId, botUserId, []);
  return server !== null && managesRoles(server, guildId);
}

// Staff roles that whoever holds the bot's token could give or take: those below its highest.
function staffBelow(server: ServerRoles, guildId: string): string[] {
  const top = highestPosition(factsOf(server), server.botRoleIds);
  return server.roles
    .filter(({ roleId, permissions, position, granted, managed }) => {
      const staff = granted || (BigInt(permissions) & STAFF_PERMISSIONS) !== 0n;
      // At the same position Discord orders by id: warned either way.
      return staff && !managed && position <= top && roleId !== guildId && !server.botRoleIds.includes(roleId);
    })
    .map(({ roleId }) => roleId);
}

function warningsOf(
  server: ServerRoles,
  guildId: string,
  botId: string,
  settings: RolesSettings,
  channels: Channels,
): RoleWarning[] {
  const roles = factsOf(server);
  const top = highestPosition(roles, server.botRoleIds);
  const { verificationRoleId, verificationChannelId } = settings;
  const warnings: RoleWarning[] = [];
  if (!managesRoles(server, guildId)) warnings.push({ code: 'noManageRoles' });
  if (verificationChannelId !== null) {
    const channel = channels.find(({ channelId }) => channelId === verificationChannelId);
    if (!channel || !speaks(inChannel(server, guildId, botId, server.botRoleIds, channel))) {
      warnings.push({ code: 'noChannel' });
    }
  }
  for (const roleId of chosenRoles(settings)) {
    if ((roles.get(roleId)?.position ?? 0) >= top) warnings.push({ code: 'roleAbove', roleId });
  }
  for (const roleId of staffBelow(server, guildId)) warnings.push({ code: 'staffBelow', roleId });
  const open = channels.some(
    (channel) =>
      channel.channelId !== verificationChannelId &&
      // Nobody has this user id, so only @everyone counts.
      (inChannel(server, guildId, '0', [], channel) & ViewChannel) !== 0n,
  );
  if (verificationRoleId !== null && open) warnings.push({ code: 'openServer' });
  return warnings;
}

// Every role that members get by themselves, each once.
function chosenRoles({ joinRoleIds, verificationRoleId, panelRoleIds }: RolesSettings): string[] {
  const verification = verificationRoleId === null ? [] : [verificationRoleId];
  return [...new Set([...joinRoleIds, ...verification, ...panelRoleIds])];
}

function opensOf(settings: RolesSettings, channels: Channels): RolesView['opens'] {
  return chosenRoles(settings).flatMap((roleId) =>
    channels
      .filter(({ overwrites }) =>
        overwrites.some((one) => one.id === roleId && (BigInt(one.allow) & ViewChannel) !== 0n),
      )
      .map(({ channelId }) => ({ roleId, channelId })),
  );
}

// What follows from a change of the panels. A panel moved or removed has no message any more.
function panelsKept(before: RolesSettings, panels: readonly Panel[]) {
  const stays = (id: string) => {
    const was = before.panels.find((panel) => panel.id === id)?.channelId;
    return panels.some((panel) => panel.id === id && panel.channelId === was);
  };
  return {
    panelRoleIds: [...new Set(panels.flatMap(({ roleIds }) => roleIds))],
    panelMessageIds: Object.fromEntries(Object.entries(before.panelMessageIds).filter(([id]) => stays(id))),
  };
}

export function createRoleSetup(options: RoleSetupOptions): RoleSetup {
  const { pool, configuration, alerts, sensitive, logger, now = Date.now } = options;
  const told = new Set<string>();
  const posting = new Set<string>();

  const serverOf = async (guildId: string) => {
    const botId = options.botUserId();
    const server = botId === undefined ? null : await loadServerRoles(pool, guildId, botId, sensitive);
    return server && botId !== undefined ? { server, botId } : null;
  };
  const channelsOf = (guildId: string) => options.channels(guildId, AbortSignal.timeout(CALL_MS));

  async function mayPost({ guildId, staff }: Asking, channelId: string): Promise<Outcome> {
    const found = await serverOf(guildId);
    const refused = await refusedToPost(found, guildId, staff, () => channelsOf(guildId), channelId);
    return refused ? refuse(refused) : { ok: true };
  }

  const stored = async ({ guildId, staff }: Asking) => {
    const found = await configuration.viewSettings({ guildId, moduleId: MODULE, staff });
    return found.ok ? { ...found, value: found.value as unknown as RolesSettings } : found;
  };
  const write = ({ guildId, staff }: Asking, revision: number, value: RolesSettings, confirmed = false) =>
    configuration.writeSettings({ guildId, moduleId: MODULE, staff, revision, value, confirmed });

  async function shownOf(guildId: string, panels: readonly Panel[]): Promise<ShownPanel[]> {
    const found = await serverOf(guildId);
    if (!found) return [];
    const names = new Map(found.server.roles.map(({ roleId, name }) => [roleId, name]));
    return panels.map((panel) => ({
      panel,
      roles: panel.roleIds.flatMap((roleId) => {
        const name = names.get(roleId);
        return name === undefined ? [] : [{ roleId, name }];
      }),
    }));
  }

  // Sends, and tells whether Discord took it.
  async function send(guildId: string, post: (signal: AbortSignal) => Promise<string>): Promise<string | null> {
    try {
      return await post(AbortSignal.timeout(CALL_MS));
    } catch (error) {
      logger.warn('roles.post_failed', { guildId, ...errorSummary(error) });
      return null;
    }
  }

  async function postOnce({ panelId, ...request }: Asking & { panelId?: string }): Promise<Outcome> {
    const current = await stored(request);
    if (!current.ok) return current;
    const { value } = current;
    const panel = value.panels.find(({ id }) => id === panelId);
    const channelId = panelId === undefined ? value.verificationChannelId : (panel?.channelId ?? null);
    const [shown] = panel ? await shownOf(request.guildId, [panel]) : [];
    const ready = panelId === undefined ? value.verificationRoleId !== null : (shown?.roles.length ?? 0) > 0;
    if (!ready || channelId === null) return refuse(panelId === undefined ? 'notConfigured' : 'panelNotConfigured');
    const allowed = await mayPost(request, channelId);
    if (!allowed.ok) return allowed;
    const messageId = await send(request.guildId, (signal) =>
      shown
        ? options.postPanel(request.guildId, channelId, shown, signal)
        : options.post(request.guildId, channelId, signal),
    );
    if (messageId === null) return refuse('postFailed');
    return write(request, current.revision, {
      ...value,
      ...(panelId === undefined
        ? { verificationMessageId: messageId }
        : { panelMessageIds: { ...value.panelMessageIds, [panelId]: messageId } }),
    });
  }

  return {
    async panels(guildId, { userId, roleIds }) {
      if (!(await configuration.isModuleEnabled({ guildId, moduleId: MODULE }))) return [];
      const { value } = await configuration.readSettings({ guildId, moduleId: MODULE });
      const { panels, panelMessageIds } = value as unknown as RolesSettings;
      const found = await serverOf(guildId);
      if (!found) return [];
      const channels = await channelsOf(guildId);
      // What a panel's channel keeps from a member, `/roles pick` does not hand them.
      const views = (channelId: string | null) => {
        const channel = channels.find((one) => one.channelId === channelId);
        if (!channel) return false;
        if (userId === found.server.ownerId) return true;
        return (inChannel(found.server, guildId, userId, roleIds, channel) & ViewChannel) !== 0n;
      };
      const posted = panels.filter(({ id, channelId }) => id in panelMessageIds && views(channelId));
      const shown = await shownOf(guildId, posted);
      return shown
        .filter(({ roles }) => roles.length > 0)
        .map((one) => ({ ...one, messageId: panelMessageIds[one.panel.id] }));
    },

    async view(request) {
      const current = await stored(request);
      if (!current.ok) return current;
      const found = await serverOf(request.guildId);
      if (!found) return refuse('unavailable');
      const channels = await channelsOf(request.guildId);
      const { revision, value: settings } = current;
      const warnings = warningsOf(found.server, request.guildId, found.botId, settings, channels);
      const roleIds = found.server.roles.map(({ roleId }) => roleId);
      const channelIds = channels.map(({ channelId }) => channelId);
      return { ok: true, revision, settings, warnings, roleIds, channelIds, opens: opensOf(settings, channels) };
    },

    async save({ revision, patch, confirmed, ...request }) {
      const current = await stored(request);
      if (!current.ok) return current;
      if (current.revision !== revision) return { ok: false, reasonKey: 'errors.stale_revision' };
      const before = current.value;
      const channelId = patch.verificationChannelId;
      const moved = channelId !== undefined && channelId !== before.verificationChannelId;
      if (moved && channelId !== null) {
        const allowed = await mayPost(request, channelId);
        if (!allowed.ok) return allowed;
      }
      // A channel given to a panel is checked as that of the verification message.
      for (const { id, channelId: chosen } of patch.panels ?? []) {
        if (chosen === null || chosen === before.panels.find((panel) => panel.id === id)?.channelId) continue;
        const allowed = await mayPost(request, chosen);
        if (!allowed.ok) return allowed;
      }
      const value = {
        ...before,
        ...patch,
        // A button left in another channel stops working.
        ...(moved && { verificationMessageId: null }),
        ...(patch.joinRoleIds && { joinRolesSince: new Date(now()).toISOString() }),
        ...(patch.panels && panelsKept(before, patch.panels)),
      };
      // The schema refuses it too, without saying why.
      const verification = value.verificationRoleId;
      if (verification !== null && value.panelRoleIds.includes(verification)) return refuse('verifyInPanel');
      return write(request, revision, value, confirmed);
    },

    // One at a time: of two posts at once, one button would be left answering nothing.
    async post(request) {
      if (posting.has(request.guildId)) return refuse('posting');
      posting.add(request.guildId);
      try {
        return await postOnce(request);
      } finally {
        posting.delete(request.guildId);
      }
    },

    async rolesChanged(guildId) {
      if (!(await configuration.isModuleEnabled({ guildId, moduleId: MODULE }))) return;
      const { value } = await configuration.readSettings({ guildId, moduleId: MODULE });
      const settings = value as unknown as RolesSettings;
      // Before anything is set up, the screen says it.
      if (chosenRoles(settings).length === 0) return;
      const found = await serverOf(guildId);
      if (!found) return;
      const roleIds = staffBelow(found.server, guildId).filter((roleId) => !told.has(`${guildId}:${roleId}`));
      if (roleIds.length === 0) return;
      for (const roleId of roleIds) told.add(`${guildId}:${roleId}`);
      // One message, however many roles.
      const more = roleIds.length - STAFF_ROLES_NAMED;
      const delivered = await alerts.tell(guildId, [
        { key: 'roles.alerts.staffBelow' },
        ...roleIds
          .slice(0, STAFF_ROLES_NAMED)
          .map((role) => ({ key: 'roles.alerts.staffBelowRole', params: { role } })),
        ...(more > 0 ? [{ key: 'roles.alerts.staffBelowMore', params: { count: more } }] : []),
      ]);
      if (!delivered) for (const roleId of roleIds) told.delete(`${guildId}:${roleId}`);
    },
  };
}
