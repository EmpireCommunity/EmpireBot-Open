import type { BotPart, CommandContext, CommandHandler, PunishmentKind } from '@empirecommunity/bot-contracts';
import { HISTORY_PAGE_SIZE, type ModerationService, type Refused, type Staff, type Undone } from '@empirecommunity/bot-domain';

import { BAN_SECONDS, DELETE_SECONDS, moderationManifest, MUTE_SECONDS } from './index.js';
import { banEnd, historyMessage, notice } from './messages.js';

/** The commands: each reads its options, asks the service and says what happened. */

const staffOf = ({ guildId, channelId, actor, interaction }: CommandContext): Staff => ({
  guildId,
  channelId,
  actor,
  interaction,
});

const option = ({ options }: CommandContext, name: string) => String(options[name] ?? '');

async function refused(context: CommandContext, refusal: Refused): Promise<void> {
  if (refusal.error === 'not_allowed') return context.reply({ key: refusal.reasonKey });
  const number = 'caseNumber' in refusal ? refusal.caseNumber : undefined;
  await context.reply({
    // A ban being made has no case yet.
    key: `moderation.errors.${refusal.error === 'in_progress' && number === undefined ? 'busy' : refusal.error}`,
    ...(number !== undefined && { params: { number } }),
  });
}

// The choices of each command, which the gateway has checked.
const DURATIONS: Partial<Record<PunishmentKind, Readonly<Record<string, number>>>> = {
  ban: BAN_SECONDS,
  mute: MUTE_SECONDS,
};

/** The direct message about what a rule of another module did. */
export const ruleNotice = (details: Parameters<typeof notice>[0]) => notice(details);

const punishment =
  (service: ModerationService, kind: PunishmentKind): CommandHandler =>
  async (context) => {
    const duration = option(context, 'duration') || undefined;
    const seconds = duration === undefined ? undefined : DURATIONS[kind]?.[duration];
    const deleted = (option(context, 'delete') || 'none') as keyof typeof DELETE_SECONDS;
    const outcome = await service.punish({
      staff: staffOf(context),
      requestId: context.requestId,
      kind,
      targetId: option(context, 'user'),
      reason: option(context, 'reason'),
      ...(seconds !== undefined && { durationSeconds: seconds }),
      ...(kind === 'ban' && { deleteMessageSeconds: DELETE_SECONDS[deleted] }),
      notice: (details) => notice(details, duration),
    });
    if (!outcome.ok) return refused(context, outcome);
    const { state, number, messageSent, endsAt } = outcome;
    // Nothing is said about a message that was never tried, such as that of a mute that was not applied.
    const said = messageSent === null ? [] : [{ key: `moderation.message.${messageSent ? 'sent' : 'not_sent'}` }];
    if (kind === 'ban' && state !== 'failed') said.unshift(banEnd('moderation.result', endsAt ?? null));
    await context.reply({ key: `moderation.result.${state}`, params: { number }, lines: said });
  };

async function sayUndone(context: CommandContext, outcome: Undone | Refused, done: string): Promise<void> {
  if (!outcome.ok) return refused(context, outcome);
  const key = outcome.alreadyGone ? 'moderation.already_gone' : done;
  await context.reply({ key, params: { number: outcome.number } });
}

const undo =
  (service: ModerationService, kind: 'ban' | 'mute'): CommandHandler =>
  async (context) => {
    const request = { staff: staffOf(context), kind, targetId: option(context, 'user') };
    const outcome = await service.undo({ ...request, reason: option(context, 'reason') });
    await sayUndone(context, outcome, 'moderation.lifted');
  };

export const moderationBotPart = (service: ModerationService) =>
  ({
    moduleId: moderationManifest.id,
    commands: {
      'moderation.ban': punishment(service, 'ban'),
      'moderation.unban': undo(service, 'ban'),
      'moderation.kick': punishment(service, 'kick'),
      'moderation.mute': punishment(service, 'mute'),
      'moderation.unmute': undo(service, 'mute'),
      'moderation.warn': punishment(service, 'warn'),
      'moderation.unwarn': async (context) => {
        const number = Number(option(context, 'case'));
        const request = { staff: staffOf(context), number, reason: option(context, 'reason') };
        await sayUndone(context, await service.voidWarning(request), 'moderation.voided');
      },
      'moderation.history': async (context) => {
        const user = option(context, 'user');
        const page = Number(context.options['page'] ?? 1);
        const outcome = await service.history(staffOf(context), user, page);
        if (!outcome.ok) return refused(context, outcome);
        const { totals, cases } = outcome;
        await context.reply(historyMessage({ user, page, pageSize: HISTORY_PAGE_SIZE, totals, cases }));
      },
    },
  }) as const satisfies BotPart;
