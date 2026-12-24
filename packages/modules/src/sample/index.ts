import type { ModuleManifest } from '@empirecommunity/bot-contracts';

import { sampleData } from './data.js';

/**
 * The sample module: one public command with a button and a table with member data, to exercise the interaction
 * pipeline and the member data flow.
 */
export const sampleManifest = {
  id: 'sample',
  commands: [
    {
      key: 'sample.hello',
      public: true,
      cooldownSeconds: 3,
      options: [{ name: 'name', type: 'string', maxLength: 80 }],
    },
  ],
  components: [{ action: 'again', type: 'button', public: true, command: 'sample.hello' }],
  data: sampleData,
} as const satisfies ModuleManifest;

/**
 * What stays installed now that the sample's command is not: its table may hold data, which export, erase and the purge
 * of a server still have to reach.
 */
export const sampleDataManifest = { id: 'sample', data: sampleData } as const satisfies ModuleManifest;
