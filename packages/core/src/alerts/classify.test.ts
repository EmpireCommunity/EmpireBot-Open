import { NO_MEMBER_DATA } from '@empirecommunity/bot-contracts';
import type { WaitingNotice } from '@empirecommunity/bot-db';
import { describe, expect, it } from 'vitest';

import { declaredNames, lineOf } from './classify.js';

const notice = (
  table: WaitingNotice['table'],
  key: Record<string, unknown>,
  names: string[] | null = [],
  dbRole = 'bot_role',
): WaitingNotice => ({ id: '1', table, operation: 'insert', key, names, dbRole, expired: false });

describe('what each identifier is counted under', () => {
  it('is its sensitive capability, its module or an announced key, and nothing when it is ordinary', () => {
    const declared = declaredNames([
      {
        id: 'lab',
        data: NO_MEMBER_DATA,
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

    expect(declared).toEqual({
      permission_grant: { 'lab.manage': ['lab.manage'], 'lab.view': [] },
      command_rule: { 'lab.lock': ['lab.manage'], 'lab.list': [], 'lab.echo': [] },
      guild_module: { lab: ['lab'] },
      guild_setting: { lab: ['webhook'] },
    });
  });
});

describe('the line of a change', () => {
  it('says what changed: a rule of a channel, the announced keys of a setting', () => {
    const rule = notice('command_rule', { commandKey: 'lab.lock', subjectType: 'channel', subjectId: '4' });
    expect(lineOf(rule).key).toBe('core.alerts.channelRule.added');

    const setting = notice('guild_setting', { moduleId: 'lab', changedKeys: ['color', 'webhook'] }, ['lab.webhook']);
    expect(lineOf(setting).params).toMatchObject({ module: 'lab', keys: 'webhook' });
  });

  it('cuts a long list of keys, and has its own words for a setting rewritten with none', () => {
    const changedKeys = Array.from({ length: 25 }, (_, index) => `k${index}`);
    const many = notice('guild_setting', { moduleId: 'gone', changedKeys }, null);
    expect(lineOf(many).params?.['keys']).toMatch(/k9, \+15$/);

    const none = notice('guild_setting', { moduleId: 'lab', changedKeys: [] }, ['lab']);
    expect(lineOf({ ...none, operation: 'update' }).key).toBe('core.alerts.settingVersion');
  });

  it('says when a setting was created, removed or given another schema version', () => {
    const whole = notice('guild_setting', { moduleId: 'lab', changedKeys: ['color'] }, ['lab']);
    expect(lineOf(whole).key).toBe('core.alerts.settingSchema.added');
    expect(lineOf({ ...whole, operation: 'delete' }).key).toBe('core.alerts.settingSchema.removed');

    const key = { moduleId: 'lab', changedKeys: ['color'], versionChanged: true };
    const upgraded = { ...notice('guild_setting', key, ['lab']), operation: 'update' };
    expect(lineOf(upgraded)).toMatchObject({ key: 'core.alerts.settingSchema.changed', params: { keys: 'color' } });
  });

  it('repeats identifiers only, whatever the writer put in the row', () => {
    const hostile = { capability: '@everyone <@1>', roleId: 'https://example.invalid' };

    const { params } = lineOf(notice('permission_grant', hostile, null, 'web role\n'));

    expect(params).toEqual({ capability: '?', role: '?', by: '?' });
  });
});
