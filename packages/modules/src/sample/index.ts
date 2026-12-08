import type { ModuleManifest } from '@empirecommunity/bot-contracts';

/** The sample module: one public command with a button, to exercise the interaction pipeline. */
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
} as const satisfies ModuleManifest;
