import { exitCodeFor } from '@empirecommunity/bot-core';
import { describe, expect, it } from 'vitest';

import { checkDeployTarget } from './deploy-guard.js';
import { installedManifests } from './modules.js';

describe('command deploy of the shipped bot', () => {
  it('refuses --global while the sample module is installed, as a configuration error', () => {
    for (const apply of [false, true]) {
      let error: unknown;
      try {
        checkDeployTarget({ guildId: null, apply }, installedManifests);
      } catch (caught) {
        error = caught;
      }
      expect(String(error)).toContain('--global');
      expect(exitCodeFor(error)).toBe(78);
    }
    expect(() => checkDeployTarget({ guildId: '100000000000000001', apply: true }, installedManifests)).not.toThrow();
    expect(() => checkDeployTarget({ guildId: null, apply: true }, [])).not.toThrow();
  });
});
