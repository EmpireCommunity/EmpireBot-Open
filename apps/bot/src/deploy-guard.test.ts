import { exitCodeFor } from '@empirecommunity/bot-core';
import { sampleManifest } from '@empirecommunity/bot-modules/sample';
import { describe, expect, it } from 'vitest';

import { checkDeployTarget } from './deploy-guard.js';
import { installedManifests } from './modules.js';

describe('command deploy', () => {
  it('refuses --global while the sample command is installed, as a configuration error', () => {
    for (const apply of [false, true]) {
      let error: unknown;
      try {
        checkDeployTarget({ guildId: null, apply }, [sampleManifest]);
      } catch (caught) {
        error = caught;
      }
      expect(String(error)).toContain('--global');
      expect(exitCodeFor(error)).toBe(78);
    }
    expect(() => checkDeployTarget({ guildId: '100000000000000001', apply: true }, [sampleManifest])).not.toThrow();
  });

  it('takes --global for the shipped bot, whose sample module is its data alone', () => {
    expect(() => checkDeployTarget({ guildId: null, apply: true }, installedManifests)).not.toThrow();
  });
});
