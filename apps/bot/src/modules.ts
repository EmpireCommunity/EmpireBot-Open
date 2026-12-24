import type { ModerationService } from "@empirecommunity/bot-domain";
import type { InstalledModule } from "@empirecommunity/bot-gateway";
import { sharedCatalogDirectory } from "@empirecommunity/bot-i18n";
import { automodDataManifest } from "@empirecommunity/bot-modules/automod";
import { messageLogDataManifest } from "@empirecommunity/bot-modules/message-log";
import { moderationManifest } from "@empirecommunity/bot-modules/moderation";
import { moderationBotPart } from "@empirecommunity/bot-modules/moderation/bot";
import { rolesManifest } from "@empirecommunity/bot-modules/roles";
import {
  type RoleServices,
  rolesBotPart,
} from "@empirecommunity/bot-modules/roles/bot";
import { sampleDataManifest } from "@empirecommunity/bot-modules/sample";
import { welcomeManifest } from "@empirecommunity/bot-modules/welcome";
import {
  welcomeBotPart,
  type WelcomeServices,
} from "@empirecommunity/bot-modules/welcome/bot";

// Installed modules: an explicit list, the same as in apps/migrate (docs/contracts/packages.md, section 5).
export const installedModules = (
  moderation: ModerationService,
  roles: RoleServices,
  welcome: WelcomeServices,
): readonly InstalledModule[] => [
  { manifest: sampleDataManifest },
  { manifest: moderationManifest, bot: moderationBotPart(moderation) },
  { manifest: rolesManifest, bot: rolesBotPart(roles) },
  { manifest: welcomeManifest, bot: welcomeBotPart(welcome) },
  // Their data only, so that it is exported, erased and purged: no server can turn either on yet.
  { manifest: messageLogDataManifest },
  { manifest: automodDataManifest },
];

/** For what needs no bot part, such as the command deploy. */
export const installedManifests = [
  sampleDataManifest,
  moderationManifest,
  rolesManifest,
  welcomeManifest,
  messageLogDataManifest,
  automodDataManifest,
] as const;

export const catalogTrees: readonly string[] = [sharedCatalogDirectory];
