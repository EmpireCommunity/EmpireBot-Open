import { z } from 'zod';

/** Commands, components and capabilities of a module manifest (docs/contracts/module.md). Data only. */

const SEGMENT = /^[a-z0-9-]{1,32}$/;
// They name parts of the catalog entry of a command, so no segment of a key may take them.
const RESERVED_SEGMENTS = new Set(['description', 'name', 'options', 'choices']);
const MAX_KEY_SEGMENTS = 3;
const MAX_OPTIONS = 25;

export const commandKeySchema = z.string().refine((key) => {
  const segments = key.split('.');
  return (
    segments.length <= MAX_KEY_SEGMENTS &&
    segments.every((segment) => SEGMENT.test(segment)) &&
    segments.slice(1).every((segment) => !RESERVED_SEGMENTS.has(segment))
  );
}, 'a command key is up to 3 segments of 1 to 32 of a-z, 0-9 and -');

export const capabilityKeySchema = z.string().regex(/^[a-z0-9-]{1,32}(\.[a-z0-9-]{1,32}){1,3}$/);

export const capabilityDeclarationSchema = z.strictObject({
  key: capabilityKeySchema,
  sensitive: z.boolean(),
});

/** Names of Discord permission flags, such as "ManageGuild". The gateway refuses an unknown one. */
export const permissionNames = z.array(z.string().regex(/^[A-Za-z]{1,64}$/)).max(60);

const optionSchema = z
  .strictObject({
    name: z.string().regex(/^[a-z0-9_-]{1,32}$/),
    type: z.enum(['string', 'integer', 'number', 'boolean', 'user', 'channel', 'role']),
    required: z.boolean().optional(),
    autocomplete: z.boolean().optional(),
    choices: z
      .array(z.union([z.string().regex(/^[A-Za-z0-9_-]{1,100}$/), z.number()]))
      .min(1)
      .max(25)
      .optional(),
    minLength: z.number().int().min(0).max(6000).optional(),
    maxLength: z.number().int().min(1).max(6000).optional(),
    minValue: z.number().optional(),
    maxValue: z.number().optional(),
  })
  .superRefine((option, context) => {
    const refuse = (message: string) => context.addIssue({ code: 'custom', message: `option ${option.name}: ${message}` });
    const isNumeric = option.type === 'integer' || option.type === 'number';
    const takesText = option.type === 'string';
    if ((option.autocomplete || option.choices) && !takesText && !isNumeric) refuse('takes no choices');
    if (option.autocomplete && option.choices) refuse('choices and autocomplete exclude each other');
    if ((option.minLength ?? option.maxLength) !== undefined && !takesText) refuse('only a string has a length');
    if ((option.minValue ?? option.maxValue) !== undefined && !isNumeric) refuse('only a number has a range');
    const bounds = [option.minValue, option.maxValue, ...(option.choices ?? [])];
    if (option.type === 'integer' && bounds.some((value) => typeof value === 'number' && !Number.isInteger(value))) {
      refuse('an integer takes whole numbers');
    }
    const expected = takesText ? 'string' : 'number';
    if (option.choices?.some((choice) => typeof choice !== expected)) refuse(`choices must be of type ${expected}`);
  });

const access = {
  capability: capabilityKeySchema.optional(),
  public: z.literal(true).optional(),
};

/** Exactly one of the two: omitting both, or giving both, is a boot error. */
function checkAccess(
  value: { capability?: string | undefined; public?: true | undefined },
  context: z.RefinementCtx,
): void {
  if ((value.capability === undefined) === (value.public === undefined)) {
    context.addIssue({ code: 'custom', message: 'declare either a capability or public: true' });
  }
}

export const commandDeclarationSchema = z
  .strictObject({
    key: commandKeySchema,
    type: z.enum(['chat', 'user', 'message']).optional(),
    ...access,
    defer: z.enum(['ephemeral', 'public']).optional(),
    cooldownSeconds: z.number().int().min(0).max(86_400).optional(),
    options: z.array(optionSchema).max(MAX_OPTIONS).optional(),
    /** User and message commands only: slash commands share the one of the manifest. */
    defaultMemberPermissions: permissionNames.optional(),
  })
  .superRefine((command, context) => {
    const refuse = (message: string) => context.addIssue({ code: 'custom', message: `${command.key}: ${message}` });
    checkAccess(command, context);
    const isChat = (command.type ?? 'chat') === 'chat';
    if (isChat && command.defaultMemberPermissions) refuse('a slash command takes the permissions of the manifest');
    if (!isChat && command.options) refuse('only a slash command takes options');
    const options = command.options ?? [];
    if (new Set(options.map(({ name }) => name)).size !== options.length) refuse('option declared twice');
    const firstOptional = options.findIndex((option) => option.required !== true);
    if (firstOptional !== -1 && options.slice(firstOptional).some((option) => option.required === true)) {
      refuse('required options come first');
    }
  });

const modalFieldSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9_-]{1,32}$/),
  style: z.enum(['short', 'paragraph']),
  required: z.boolean().optional(),
  minLength: z.number().int().min(0).max(4000).optional(),
  maxLength: z.number().int().min(1).max(4000),
});

export const componentDeclarationSchema = z
  .strictObject({
    action: z.string().regex(/^[a-z0-9-]{1,32}$/),
    type: z.enum(['button', 'select', 'modal']),
    ...access,
    /** The command whose channel rules and denies also apply here. */
    command: commandKeySchema.optional(),
    defer: z.enum(['ephemeral', 'update']).optional(),
    /**
     * A member waits this long between uses, shared by the module's components that declare one. Fixed: no override,
     * and checked before anything is read.
     */
    cooldownSeconds: z.number().int().min(1).max(86_400).optional(),
    /** A modal declares its text inputs: what arrives is checked against them. */
    fields: z.array(modalFieldSchema).min(1).max(5).optional(),
  })
  .superRefine((component, context) => {
    checkAccess(component, context);
    if (component.public && component.command === undefined) {
      context.addIssue({ code: 'custom', message: `${component.action}: a public component names its command` });
    }
    if ((component.type === 'modal') !== (component.fields !== undefined)) {
      context.addIssue({ code: 'custom', message: `${component.action}: a modal, and only a modal, declares fields` });
    }
    if (component.type === 'modal' && component.defer === 'update') {
      context.addIssue({ code: 'custom', message: `${component.action}: a modal defers a reply, not an update` });
    }
  });

export type CapabilityDeclaration = z.infer<typeof capabilityDeclarationSchema>;
export type CommandOptionDeclaration = z.infer<typeof optionSchema>;
export type CommandDeclaration = z.infer<typeof commandDeclarationSchema>;
export type ModalFieldDeclaration = z.infer<typeof modalFieldSchema>;
export type ComponentDeclaration = z.infer<typeof componentDeclarationSchema>;
