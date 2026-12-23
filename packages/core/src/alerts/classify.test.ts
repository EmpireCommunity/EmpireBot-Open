import type { ChangeNotice } from '@empirecommunity/bot-contracts';
import { describe, expect, it } from 'vitest';

import { alertCatalogOf, classify } from './classify.js';

const catalog = alertCatalogOf([
  {
    id: 'lab',
    capabilities: [
      { key: 'lab.manage', sensitive: true },
      { key: 'lab.view', sensitive: false },
    ],
    commands: [
      { key: 'lab.lock', capability: 'lab.manage' },
      { key: 'lab.list', capability: 'lab.view' },
      { key: 'lab.echo', public: true },
    ],
    // Only the announced keys are read here.
    settings: { capability: 'lab.manage', announce: ['webhook'] } as never,
  },
]);

const notice = (table: ChangeNotice['table'], key: Record<string, unknown>, dbRole = 'bot_role'): ChangeNotice => ({
  id: '1',
  table,
  operation: 'insert',
  key,
  dbRole,
});

describe('what is announced', () => {
  it.each([
    ['a grant of a sensitive capability', 'permission_grant', { capability: 'lab.manage', roleId: '1' }, true],
    ['a grant of an ordinary one', 'permission_grant', { capability: 'lab.view', roleId: '1' }, false],
    ['a grant of one nobody declares', 'permission_grant', { capability: 'x.y', roleId: '1' }, true],
    ['a rule of a sensitive command', 'command_rule', { commandKey: 'lab.lock' }, true],
    ['a rule of an ordinary command', 'command_rule', { commandKey: 'lab.list' }, false],
    ['a rule of a public command', 'command_rule', { commandKey: 'lab.echo' }, false],
    ['a module switch', 'guild_module', { moduleId: 'lab' }, true],
    ['a setting the module announces', 'guild_setting', { moduleId: 'lab', changedKeys: ['webhook'] }, true],
    ['another setting', 'guild_setting', { moduleId: 'lab', changedKeys: ['color'] }, false],
  ] as const)('%s', (_, table, key, expected) => {
    expect(classify(notice(table, key), catalog).sensitive).toBe(expected);
  });

  it('says what changed: a rule of a channel, the keys of a setting', () => {
    const rule = notice('command_rule', { commandKey: 'lab.lock', subjectType: 'channel', subjectId: '4' });
    expect(classify(rule, catalog).line.key).toBe('core.alerts.channelRule.added');

    const setting = notice('guild_setting', { moduleId: 'lab', changedKeys: ['color', 'webhook'] });
    expect(classify(setting, catalog).names).toEqual(['lab.webhook']);
    // A row without the list of keys is still a line.
    expect(classify(notice('guild_setting', { moduleId: 'gone' }, 'web_role'), catalog).line.params?.['keys']).toBe('');
    const many = notice('guild_setting', { moduleId: 'gone', changedKeys: Array.from({ length: 25 }, (_, i) => `k${i}`) });
    expect(classify(many, catalog).line.params?.['keys']).toMatch(/k9, \+15$/);
  });

  it('repeats identifiers only, whatever the writer put in the row', () => {
    const hostile = { capability: '@everyone <@1>', roleId: 'https://example.invalid' };

    const { line, names } = classify(notice('permission_grant', hostile, 'web role\n'), catalog);

    expect(line.params).toEqual({ capability: '?', role: '?', by: '?' });
    // Nor is a made-up name counted on its own in a summary.
    expect(names).toEqual([]);
  });
});
