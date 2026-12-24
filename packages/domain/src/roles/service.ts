import type { CallResult, InteractionContext, MessageParams, Person, RolePort } from '@empirecommunity/bot-contracts';
import type { AlertService, Authorizer, ConfigurationService, Logger, Outcome } from '@empirecommunity/bot-core';

/**
 * Gives a member one of the roles that members get without a staff member giving it
 * (docs/contracts/joining-roles.md, "Which role may be given"). The role is checked again here, right before the call.
 */

const MODULE = 'roles';
const CAPABILITY = 'roles.assign';
/** How long the call to Discord may take. */
const CALL_MS = 10_000;
/** How long after an alert that did not arrive before it is tried again. */
const RETRY_ALERT_MS = 10 * 60_000;
/** How long after an alert before the same role may be told of again, once it was given in between. */
const ALERT_AGAIN_MS = 24 * 60 * 60_000;
const MANAGE_ROLES = 'manage-roles';
const CALLS = 'calls-refused';
/** After Discord refuses a role call that the mirror allows, none is made in that server for this long. */
const REFUSED_PAUSE_MS = 10 * 60_000;
/** The refusals that say the role itself became unsafe to give. */
const UNSAFE: ReadonlySet<string> = new Set(['errors.role_permissions', 'errors.role_grants']);

export interface RoleServiceOptions {
  readonly authorizer: Pick<Authorizer, 'authorize'>;
  readonly port: Pick<RolePort, 'addRole' | 'timedOutUntil'>;
  /** What the mirror knows of rules screening; null when it does not. */
  readonly pending: (person: Person) => Promise<boolean | null>;
  /** Whether the bot holds Manage Roles: without it Discord refuses every call, and counts each. */
  readonly botMayGive: (guildId: string) => Promise<boolean>;
  readonly configuration: Pick<ConfigurationService, 'isModuleEnabled' | 'readSettings'>;
  /** Where staff hear that a configured role is no longer given. */
  readonly alerts: Pick<AlertService, 'tell'>;
  readonly logger: Logger;
  readonly callLimitMs?: number;
  readonly now?: () => number;
}

export interface Verification extends Person {
  readonly channelId: string | null;
  readonly interaction: InteractionContext;
  /** The message whose button was pressed; absent for `/roles verify`. */
  readonly messageId?: string;
}

export interface RoleService {
  /** One of the configured join roles, to who joined. */
  join(person: Person, roleId: string): Promise<Outcome>;
  /** The configured verification role, to the member who asks for it. */
  verify(request: Verification): Promise<Outcome>;
}

const refuse = (code: string) => ({ ok: false, reasonKey: `errors.${code}` }) as const;
const unverified = (code: string, params?: MessageParams) =>
  ({ ok: false, reasonKey: `roles.verify.${code}`, ...(params && { params }) }) as const;

const DAY_MS = 24 * 60 * 60_000;
// docs.discord.com/developers/reference#snowflakes: the first 42 bits are the time the account was made.
const createdAt = (userId: string) => Number((BigInt(userId) >> 22n) + 1_420_070_400_000n);

export function createRoleService(options: RoleServiceOptions): RoleService {
  const { authorizer, port, configuration, alerts, logger, callLimitMs = CALL_MS, now = Date.now } = options;
  // Per server and role: when staff were last told and when they may be again, never while the role is not given. In
  // memory: a restart tells again.
  const told = new Map<string, { readonly at: number; readonly next: number }>();

  // `subject` is the role that became unsafe, or what the bot itself lacks.
  async function tellOnce(guildId: string, subject: string, line: Parameters<AlertService['tell']>[1]): Promise<void> {
    const key = `${guildId}:${subject}`;
    const at = now();
    if (at < (told.get(key)?.next ?? 0)) return;
    // Held before the post, so that a burst of joins posts it once.
    told.set(key, { at, next: Infinity });
    const delivered = await alerts.tell(guildId, line);
    if (!delivered) told.set(key, { at, next: now() + RETRY_ALERT_MS });
  }

  // Not at once: whether a role may be given can depend on who asks, and members taking turns would repeat the alert.
  function given(guildId: string, subject: string): void {
    const key = `${guildId}:${subject}`;
    const last = told.get(key);
    if (last?.next === Infinity) told.set(key, { at: last.at, next: last.at + ALERT_AGAIN_MS });
  }

  const settingsOf = async (guildId: string) => {
    if (!(await configuration.isModuleEnabled({ guildId, moduleId: MODULE }))) return null;
    return (await configuration.readSettings({ guildId, moduleId: MODULE })).value;
  };

  // Refusals count towards Discord's limit for the bot's whole address, which every server shares.
  const refusedUntil = new Map<string, number>();

  // One change at a time per member.
  const verifying = new Set<string>();

  // Why this member may not verify yet, or null.
  async function notYet(person: Person, minAccountAgeDays: number) {
    // Unknown counts as still on the rules screening.
    if ((await options.pending(person)) !== false) return unverified('pending');
    // Before the timeout, which costs a request to Discord.
    const young = minAccountAgeDays > 0 && now() - createdAt(person.userId) < minAccountAgeDays * DAY_MS;
    if (young) return unverified('tooNew', { count: minAccountAgeDays });
    const until = await port.timedOutUntil(person, AbortSignal.timeout(callLimitMs));
    return until !== null && Date.parse(until) > now() ? unverified('timedOut') : null;
  }

  async function add(
    person: Person,
    roleId: string,
    request: Parameters<Authorizer['authorize']>[0],
    reason: string,
  ): Promise<Outcome> {
    const decision = await authorizer.authorize(request);
    if (!decision.allowed) {
      if (UNSAFE.has(decision.reasonKey)) {
        const line = { key: 'roles.alerts.unsafe', params: { role: roleId } };
        await tellOnce(person.guildId, roleId, line);
      }
      // No mention: the role that was chosen is gone.
      if (decision.reasonKey === 'errors.role_missing') {
        await tellOnce(person.guildId, roleId, { key: 'roles.alerts.missing' });
      }
      return { ok: false, reasonKey: decision.reasonKey };
    }
    if (!(await options.botMayGive(person.guildId))) {
      await tellOnce(person.guildId, MANAGE_ROLES, { key: 'roles.alerts.noManageRoles' });
      return unverified('noPermission');
    }
    given(person.guildId, MANAGE_ROLES);
    if (now() < (refusedUntil.get(person.guildId) ?? 0)) return refuse('role_not_given');
    const signal = AbortSignal.timeout(callLimitMs);
    let result: CallResult;
    try {
      result = await port.addRole(person, roleId, { reason, signal });
    } catch {
      result = 'unknown';
    }
    if (result === 'done') {
      given(person.guildId, roleId);
      given(person.guildId, CALLS);
      return { ok: true };
    }
    logger.warn('roles.not_given', { guildId: person.guildId, result });
    if (result === 'refused') {
      refusedUntil.set(person.guildId, now() + REFUSED_PAUSE_MS);
      await tellOnce(person.guildId, CALLS, { key: 'roles.alerts.refused' });
    }
    return refuse('role_not_given');
  }

  async function check({ guildId, userId, channelId, interaction, messageId }: Verification): Promise<Outcome> {
    const settings = await settingsOf(guildId);
    if (!settings) return refuse('module_disabled');
    const roleId = settings['verificationRoleId'] as string | null;
    // Only the button the bot posted and staff have not replaced since.
    const replaced = messageId !== undefined && messageId !== settings['verificationMessageId'];
    if (roleId === null || replaced) return refuse('role_not_offered');
    // Nothing to change, so Discord is not asked.
    if (interaction.actorRoleIds.includes(roleId)) return { ok: true };
    const request = {
      guildId,
      actor: { kind: 'member', userId },
      public: true,
      command: 'roles.verify',
      ...(channelId !== null && { channelId }),
      interaction,
      target: { roleId, userId, purpose: 'verification' },
    } as const;
    const person = { guildId, userId };
    const refusal = await notYet(person, (settings['minAccountAgeDays'] as number | undefined) ?? 0);
    return refusal ?? (await add(person, roleId, request, 'verification'));
  }

  return {
    async join(person, roleId) {
      const { guildId, userId } = person;
      const settings = await settingsOf(guildId);
      if (!settings) return refuse('module_disabled');
      if (!(settings['joinRoleIds'] as string[]).includes(roleId)) return refuse('role_not_offered');
      // Read as the role leaves the queue: who left and came back since may be on the screening again.
      if ((await options.pending(person)) !== false) return unverified('pending');
      const actor = { kind: 'system', origin: 'roles.join' } as const;
      const request = { guildId, actor, capability: CAPABILITY, target: { roleId, userId } };
      const outcome = await add(person, roleId, request, 'on join');
      // After a refused call the member waits, as one who cannot be judged, instead of going without the role.
      const stopped = !outcome.ok && now() < (refusedUntil.get(guildId) ?? 0);
      return stopped && outcome.reasonKey === 'errors.role_not_given' ? refuse('permissions_unavailable') : outcome;
    },

    async verify(request) {
      // Held before anything is read: a second click must not slip between.
      const key = `${request.guildId}:${request.userId}`;
      if (verifying.has(key)) return unverified('inProgress');
      verifying.add(key);
      try {
        return await check(request);
      } finally {
        verifying.delete(key);
      }
    },
  };
}
