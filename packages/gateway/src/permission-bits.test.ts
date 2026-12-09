// bot-core keeps its own copy of the bits, without loading the library: this holds the two together.
import { DANGEROUS_PERMISSIONS, VIEW_AND_SPEAK_PERMISSIONS } from '@empirecommunity/bot-core';
import { PermissionFlagsBits } from 'discord.js';
import { describe, expect, it } from 'vitest';

// docs.discord.com/developers/topics/permissions: marked as requiring two-factor, read on 2026-12-09.
const NEEDS_TWO_FACTOR = [
  'KickMembers',
  'BanMembers',
  'Administrator',
  'ManageChannels',
  'ManageGuild',
  'ManageMessages',
  'ManageRoles',
  'ManageWebhooks',
  'ManageGuildExpressions',
  'ManageThreads',
  'ViewCreatorMonetizationAnalytics',
];

describe('the permission bits of the permission check', () => {
  it.each(Object.entries({ ...DANGEROUS_PERMISSIONS, ...VIEW_AND_SPEAK_PERMISSIONS }))(
    'match the library for %s',
    (name, value) => {
      expect(PermissionFlagsBits[name as keyof typeof PermissionFlagsBits]).toBe(value);
    },
  );

  it('count as dangerous every permission Discord asks two-factor for', () => {
    expect(Object.keys(DANGEROUS_PERMISSIONS)).toEqual(expect.arrayContaining(NEEDS_TWO_FACTOR));
  });
});
