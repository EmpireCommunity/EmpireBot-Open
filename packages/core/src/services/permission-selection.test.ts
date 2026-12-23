import type { PermissionSet } from '@empirecommunity/bot-contracts';
import { describe, expect, it } from 'vitest';

import { applyEdit, clearedBy, entriesOf, MAX_SELECTION, type PermissionSubject } from './permission-selection.js';

const ROLE = '1';
const OTHER = '2';
const GONE = '3';
const CHANNEL = '4';
const existing = { roleIds: [ROLE, OTHER], channelIds: [CHANNEL] };
const command: PermissionSubject = { kind: 'command', key: 'lab.echo' };
const capability: PermissionSubject = { kind: 'capability', key: 'lab.manage' };

const rule = (subjectId: string, effect: 'allow' | 'deny' | null, cooldownSeconds: number | null = null) => ({
  commandKey: 'lab.echo',
  subjectType: 'role' as const,
  subjectId,
  effect,
  cooldownSeconds,
});
const set = (commandRules: PermissionSet['commandRules'], grants: PermissionSet['grants'] = []) => ({
  grants,
  commandRules,
});

describe('a choice of a menu', () => {
  it('keeps what the menu could not show: entries of deleted roles and other subjects', () => {
    const other = { ...rule(ROLE, 'allow'), commandKey: 'lab.who' };
    const channel = { ...rule(CHANNEL, 'allow'), subjectType: 'channel' as const };
    const before = set([rule(ROLE, 'allow'), rule(GONE, 'allow'), other, channel]);

    const after = applyEdit(before, command, { list: 'role', effect: 'allow', ids: [] }, existing);

    expect(after?.commandRules).toEqual([rule(GONE, 'allow'), other, channel]);
  });

  it('changes the effect and keeps the waiting time, and the other way round', () => {
    const before = set([rule(ROLE, 'allow', 30), rule(OTHER, null, 30)]);

    const denied = applyEdit(before, command, { list: 'role', effect: 'deny', ids: [ROLE] }, existing);
    expect(denied?.commandRules).toEqual([rule(ROLE, 'deny', 30), rule(OTHER, null, 30)]);

    const cleared = applyEdit(before, command, { list: 'role', cooldownSeconds: 30, ids: [] }, existing);
    expect(cleared?.commandRules).toEqual([rule(ROLE, 'allow')]);
  });

  it('moves a role from denied to allowed rather than naming it twice', () => {
    const before = set([], [{ roleId: ROLE, capability: 'lab.manage', effect: 'deny' }]);

    const after = applyEdit(before, capability, { list: 'role', effect: 'allow', ids: [ROLE] }, existing);

    expect(after?.grants).toEqual([{ roleId: ROLE, capability: 'lab.manage', effect: 'allow' }]);
  });

  it('removes only what names a deleted role, when asked', () => {
    const before = set([rule(ROLE, 'allow'), rule(GONE, 'allow')]);
    expect(entriesOf(before, command, existing).gone).toBe(1);

    expect(applyEdit(before, command, { removeGone: true }, existing)?.commandRules).toEqual([rule(ROLE, 'allow')]);
  });

  it('removes the grants of a deleted role, and takes no channel or waiting time for a capability', () => {
    const grants = [
      { roleId: ROLE, capability: 'lab.manage', effect: 'allow' },
      { roleId: GONE, capability: 'lab.manage', effect: 'allow' },
      { roleId: GONE, capability: 'lab.other', effect: 'allow' },
    ] as const;
    const before = set([], [...grants]);

    const cleaned = applyEdit(before, capability, { removeGone: true }, existing);
    expect(cleaned?.grants).toEqual([grants[0], grants[2]]);

    const channels = { list: 'channel', effect: 'allow', ids: [CHANNEL] } as const;
    const waiting = { list: 'role', cooldownSeconds: 5, ids: [ROLE] } as const;
    expect(applyEdit(before, capability, channels, existing)).toBeNull();
    expect(applyEdit(before, capability, waiting, existing)).toBeNull();
  });

  it('names what it no longer holds, of the list and value the menu shows', () => {
    const before = set([rule(ROLE, 'allow', 30), rule(OTHER, 'deny'), rule(GONE, 'allow')]);

    expect(clearedBy(before, command, { list: 'role', effect: 'allow', ids: [] }, existing)).toEqual([ROLE]);
    expect(clearedBy(before, command, { list: 'role', cooldownSeconds: 30, ids: [] }, existing)).toEqual([ROLE]);
    expect(clearedBy(before, command, { list: 'role', effect: 'allow', ids: [ROLE] }, existing)).toEqual([]);
    expect(clearedBy(before, command, { removeGone: true }, existing)).toEqual([]);
  });

  it('is refused when more is stored than a menu shows', () => {
    const ids = Array.from({ length: MAX_SELECTION + 1 }, (_, index) => String(index + 10));
    const many = set(ids.map((id) => rule(id, 'allow')));

    const edit = { list: 'role', effect: 'allow', ids: [] } as const;

    expect(applyEdit(many, command, edit, { roleIds: ids, channelIds: [] })).toBeNull();
    const grants = ids.map((roleId) => ({ roleId, capability: 'lab.manage', effect: 'allow' }) as const);
    expect(applyEdit(set([], grants), capability, edit, { roleIds: ids, channelIds: [] })).toBeNull();
  });
});
