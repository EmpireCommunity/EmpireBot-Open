import { ConfigError } from '@empirecommunity/bot-core';
import type { ModuleManifest } from '@empirecommunity/bot-contracts';
import type { DeployTarget } from '@empirecommunity/bot-gateway';
import { sampleManifest } from '@empirecommunity/bot-modules/sample';

/** The sample module is for development: its command is never registered for every server. */
export function checkDeployTarget(target: DeployTarget, manifests: readonly ModuleManifest[]): void {
  if (target.guildId !== null || !manifests.some(({ id }) => id === sampleManifest.id)) return;
  const reason = `--global is refused while the ${sampleManifest.id} module is installed: use --guild <server id>`;
  throw new ConfigError('command deploy', [{ key: 'arguments', reason }]);
}
