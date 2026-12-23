import { z } from 'zod';

import { capabilityKeySchema, commandKeySchema } from './commands.js';

/**
 * The grants and command rules of one server as they are read and sent back (docs/contracts/panel.md, "API v1"): the
 * same shape for Discord and the panel. All of it is input.
 */

export const MAX_RULE_ENTRIES = 1000;
const MAX_COOLDOWN_SECONDS = 86_400;

const snowflake = z.string().regex(/^[0-9]{1,20}$/);
const effect = z.enum(['allow', 'deny']);

export const grantSchema = z.strictObject({ roleId: snowflake, capability: capabilityKeySchema, effect });

export const commandRuleSchema = z
  .strictObject({
    commandKey: commandKeySchema,
    subjectType: z.enum(['role', 'channel']),
    subjectId: snowflake,
    effect: effect.nullable(),
    cooldownSeconds: z.number().int().min(0).max(MAX_COOLDOWN_SECONDS).nullable(),
  })
  .refine((rule) => rule.effect !== null || rule.cooldownSeconds !== null, 'a rule has an effect or a cooldown');

const unique = <T>(entries: readonly T[], key: (entry: T) => string) =>
  new Set(entries.map(key)).size === entries.length;

export const permissionSetSchema = z.strictObject({
  grants: z
    .array(grantSchema)
    .max(MAX_RULE_ENTRIES)
    .refine((grants) => unique(grants, (g) => `${g.roleId} ${g.capability}`), 'a grant appears twice'),
  commandRules: z
    .array(commandRuleSchema)
    .max(MAX_RULE_ENTRIES)
    .refine((rules) => unique(rules, (r) => `${r.commandKey} ${r.subjectType} ${r.subjectId}`), 'a rule appears twice'),
});

export type GrantEntry = z.infer<typeof grantSchema>;
export type CommandRuleEntry = z.infer<typeof commandRuleSchema>;
export type PermissionSet = z.infer<typeof permissionSetSchema>;
