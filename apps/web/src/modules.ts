import { sharedCatalogDirectory } from "@empirecommunity/bot-i18n";
import { automodDataManifest } from "@empirecommunity/bot-modules/automod";
import { messageLogDataManifest } from "@empirecommunity/bot-modules/message-log";
import { moderationManifest } from "@empirecommunity/bot-modules/moderation";
import { rolesManifest } from "@empirecommunity/bot-modules/roles";
import { sampleDataManifest } from "@empirecommunity/bot-modules/sample";
import { welcomeManifest } from "@empirecommunity/bot-modules/welcome";

// Installed modules: an explicit list, the same as in apps/bot and apps/migrate (docs/contracts/packages.md, section 5).
export const installedModules = [
  { manifest: sampleDataManifest },
  { manifest: moderationManifest },
  { manifest: rolesManifest },
  { manifest: welcomeManifest },
  { manifest: messageLogDataManifest },
  { manifest: automodDataManifest },
] as const;

export const catalogTrees: readonly string[] = [sharedCatalogDirectory];
