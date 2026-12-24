/** One-shot: node apps/bot/dist/deploy.js (--guild <server id> | --global) [--apply] */
import { coreManifest, guardProcess, loadBotConfig, runProcess } from '@empirecommunity/bot-core';
import { deployCommands, parseDeployArguments } from '@empirecommunity/bot-gateway';
import { createTranslator, readCatalogs } from '@empirecommunity/bot-i18n';

import { checkDeployTarget } from './deploy-guard.js';
import { catalogTrees, installedManifests } from './modules.js';

guardProcess('bot');
await runProcess('bot', async () => {
  const target = parseDeployArguments(process.argv.slice(2));
  checkDeployTarget(target, installedManifests);
  const config = loadBotConfig();
  await deployCommands({
    manifests: [coreManifest, ...installedManifests],
    translator: createTranslator(readCatalogs(catalogTrees)),
    token: config.discordBotToken,
    allowedGuildIds: config.allowedGuildIds,
    target,
    write: (line) => process.stdout.write(`${line}\n`),
  });
});
