import { ConfigError } from '@empirecommunity/bot-core';
import type { DeployTarget, InstalledModule } from '@empirecommunity/bot-gateway';
import { sampleManifest } from '@empirecommunity/bot-modules/sample';

/** The sample module is for development: its command is never registered for every server. */
export function checkDeployTarget(target: DeployTarget, modules: readonly InstalledModule[]): void {
  if (target.guildId !== null || !modules.some(({ manifest }) => manifest.id === sampleManifest.id)) return;
  const reason = `--global is refused while the ${sampleManifest.id} module is installed: use --guild <server id>`;
  throw new ConfigError('command deploy', [{ key: 'arguments', reason }]);
}
