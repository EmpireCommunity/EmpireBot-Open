// The yes that some changes of /bot permissions wait for, with a service that only answers.
import type { ComponentContext, MessageSpec } from '@empirecommunity/bot-contracts';
import type { PermissionService } from '@empirecommunity/bot-core';
import { describe, expect, it, vi } from 'vitest';

import { permissionHandlers } from './core-permissions.js';

const GUILD = '1300000000000000001';
const ASKER = '1300000000000000002';
const OTHER = '1300000000000000003';
const ROLE = '1300000000000000004';

const setting = { setting: 'roles.joinRoleIds' };

/** A choice that asks first, and the button it asked with. */
async function asked() {
  const edit = vi.fn<PermissionService['edit']>(async () => ({
    ok: false,
    reasonKey: 'errors.confirm_role_held',
    held: [{ roleId: ROLE, count: 2 }],
  }));
  const handlers = permissionHandlers({
    permissions: {
      edit,
      catalog: () => ({ capabilities: ['lab.manage'], commands: [] }),
      view: async () => ({ ok: true, revision: 1, entries: [], gone: 0 }),
    },
  });

  async function press(action: string, shortId: string, userId = ASKER) {
    const sent: MessageSpec[] = [];
    const answer = async (message: MessageSpec) => void sent.push(message);
    const context = {
      guildId: GUILD,
      actor: { kind: 'member', userId },
      shortId,
      values: [ROLE],
      update: answer,
      reply: answer,
    };
    const handle = handlers.components?.[action];
    await handle?.(context as unknown as ComponentContext);
    return sent;
  }

  // The state a menu carries: the kind, the hash of the key and the revision.
  const [home] = await press('perm-home', 'home');
  const hash = (home?.selects?.[0] as unknown as { options: { value: string }[] }).options[0]?.value ?? '';
  const [, question] = await press('perm-allow', `g${hash}1`);
  const confirm = question?.buttons?.find(({ action }) => action === 'perm-confirm')?.shortId ?? '';
  expect(edit).toHaveBeenCalledOnce();
  return { edit, confirm, press };
}

describe('the confirmation of a change', () => {
  it('is taken from who was asked alone, once', async () => {
    const { edit, confirm, press } = await asked();

    expect(await press('perm-confirm', confirm, OTHER)).toEqual([{ key: 'errors.stale_revision' }]);
    expect(edit).toHaveBeenCalledOnce();

    edit.mockResolvedValueOnce({ ok: true, revision: 2, cleared: [] });
    expect(await press('perm-confirm', confirm)).toEqual([{ key: 'core.permissions.confirmed' }]);
    expect(edit).toHaveBeenLastCalledWith(expect.objectContaining({ confirmed: true }));
    expect(await press('perm-confirm', confirm)).toEqual([{ key: 'errors.stale_revision' }]);
    expect(edit).toHaveBeenCalledTimes(2);
  });

  it('says what a refusal of the yes names', async () => {
    const { edit, confirm, press } = await asked();
    edit.mockResolvedValueOnce({ ok: false, reasonKey: 'errors.role_self_given', params: setting });

    expect(await press('perm-confirm', confirm)).toEqual([{ key: 'errors.role_self_given', params: setting }]);
  });
});
