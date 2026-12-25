/**
 * The Discord permission bits the permission check reads. bot-core does not load discord.js: a test in the gateway
 * compares these with the library's, so that a library update cannot leave them behind.
 */

const bit = (position: bigint) => 1n << position;

/** What a role may never carry unless a staff member who holds it gives the role. */
export const DANGEROUS_PERMISSIONS = {
  KickMembers: bit(1n),
  BanMembers: bit(2n),
  Administrator: bit(3n),
  ManageChannels: bit(4n),
  ManageGuild: bit(5n),
  ViewAuditLog: bit(7n),
  ManageMessages: bit(13n),
  MentionEveryone: bit(17n),
  MuteMembers: bit(22n),
  DeafenMembers: bit(23n),
  MoveMembers: bit(24n),
  ManageNicknames: bit(27n),
  ManageRoles: bit(28n),
  ManageWebhooks: bit(29n),
  ManageGuildExpressions: bit(30n),
  ManageEvents: bit(33n),
  ManageThreads: bit(34n),
  ModerateMembers: bit(40n),
  ViewCreatorMonetizationAnalytics: bit(41n),
  PinMessages: bit(51n),
  BypassSlowmode: bit(52n),
} as const;

/**
 * Every bit this bot knows: bits 0 to 52, but 47. A permission Discord adds later counts as dangerous until it is
 * listed. A test in the gateway compares it with the library.
 */
export const KNOWN_PERMISSIONS = (bit(53n) - 1n) & ~bit(47n);

/** The known permissions that are not dangerous, by the library's names, in the order of their bits. */
export const MEMBER_PERMISSIONS = {
  CreateInstantInvite: bit(0n),
  AddReactions: bit(6n),
  PrioritySpeaker: bit(8n),
  Stream: bit(9n),
  ViewChannel: bit(10n),
  SendMessages: bit(11n),
  SendTTSMessages: bit(12n),
  EmbedLinks: bit(14n),
  AttachFiles: bit(15n),
  ReadMessageHistory: bit(16n),
  UseExternalEmojis: bit(18n),
  ViewGuildInsights: bit(19n),
  Connect: bit(20n),
  Speak: bit(21n),
  UseVAD: bit(25n),
  ChangeNickname: bit(26n),
  UseApplicationCommands: bit(31n),
  RequestToSpeak: bit(32n),
  CreatePublicThreads: bit(35n),
  CreatePrivateThreads: bit(36n),
  UseExternalStickers: bit(37n),
  SendMessagesInThreads: bit(38n),
  UseEmbeddedActivities: bit(39n),
  UseSoundboard: bit(42n),
  CreateGuildExpressions: bit(43n),
  CreateEvents: bit(44n),
  UseExternalSounds: bit(45n),
  SendVoiceMessages: bit(46n),
  SetVoiceChannelStatus: bit(48n),
  SendPolls: bit(49n),
  UseExternalApps: bit(50n),
} as const;

/** All that a verification role may add to what the member already has. */
export const VIEW_AND_SPEAK_PERMISSIONS = {
  ViewChannel: bit(10n),
  SendMessages: bit(11n),
  ReadMessageHistory: bit(16n),
  Connect: bit(20n),
  Speak: bit(21n),
} as const;

const combine = (bits: Readonly<Record<string, bigint>>) => Object.values(bits).reduce((all, one) => all | one, 0n);

export const DANGEROUS = combine(DANGEROUS_PERMISSIONS);
/** Who is staff, by permission (docs/contracts/permissions.md, "Staff roles"): narrower than what is dangerous. */
export const STAFF_PERMISSIONS = [
  'Administrator',
  'ManageGuild',
  'ManageRoles',
  'ManageChannels',
  'KickMembers',
  'BanMembers',
  'ModerateMembers',
  'ManageMessages',
].reduce((bits, name) => bits | DANGEROUS_PERMISSIONS[name as keyof typeof DANGEROUS_PERMISSIONS], 0n);
export const VIEW_AND_SPEAK = combine(VIEW_AND_SPEAK_PERMISSIONS);
/** Every bit, those Discord adds later included. */
export const ALL_PERMISSIONS = -1n;
