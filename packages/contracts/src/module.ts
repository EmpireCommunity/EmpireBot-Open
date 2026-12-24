import { z } from 'zod';

import {
  type CapabilityDeclaration,
  capabilityDeclarationSchema,
  capabilityKeySchema,
  type CommandDeclaration,
  commandDeclarationSchema,
  type ComponentDeclaration,
  componentDeclarationSchema,
  permissionNames,
} from './commands.js';
import { type ModuleData, moduleDataSchema } from './data.js';
import { INTENT_NAMES, type IntentName } from './intents.js';

/** Longest a job may wait or be kept after it ends (docs/contracts/data.md: jobs, 7 days). */
export const MAX_JOB_RETENTION_SECONDS = 7 * 24 * 60 * 60;

const MODULE_ID = /^(?=.{1,32}$)[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const QUEUE_NAME = /^[a-z][a-z0-9-]*\.[a-z0-9-]+$/;
/** `<module>.<rule>`, the shape of a queue name. */
const ORIGIN_NAME = QUEUE_NAME;

const retention = z.number().int().min(1).max(MAX_JOB_RETENTION_SECONDS);

/** Options a module may set on a queue. Unknown keys, partitioning included, are refused. */
export const queueOptionsSchema = z.strictObject({
  policy: z.enum(['standard', 'short', 'singleton', 'stately', 'exclusive']).optional(),
  retryLimit: z.number().int().min(0).max(100).optional(),
  retryDelay: z.number().int().min(0).max(86_400).optional(),
  retryBackoff: z.boolean().optional(),
  expireInSeconds: z.number().int().min(2).max(86_400).optional(),
  retentionSeconds: retention.optional(),
  deleteAfterSeconds: retention.optional(),
  deadLetter: z.string().regex(QUEUE_NAME).optional(),
});

export const queueDeclarationSchema = z.strictObject({
  name: z.string().regex(QUEUE_NAME),
  options: queueOptionsSchema.optional(),
});

export type QueueOptions = z.infer<typeof queueOptionsSchema>;
export type QueueDeclaration = z.infer<typeof queueDeclarationSchema>;

/** What is wrong with the names and dead letter queues of one module, or null for each queue that is fine. */
function queueProblem(moduleId: string, queues: readonly QueueDeclaration[], queue: QueueDeclaration): string | null {
  if (!queue.name.startsWith(`${moduleId}.`)) return 'a queue name starts with its module id';
  if (queues.filter(({ name }) => name === queue.name).length > 1) return 'queue declared twice';
  const seen = new Set([queue.name]);
  let next = queue.options?.deadLetter;
  while (next !== undefined) {
    const target = queues.find(({ name }) => name === next);
    if (target === undefined) return 'a dead letter queue is a queue of the same module';
    if (seen.has(next)) return 'dead letter queues form a cycle';
    seen.add(next);
    next = target.options?.deadLetter;
  }
  return null;
}

/**
 * The settings a server may keep for a module. `schema` is an object schema, `defaults` is what a server without a row
 * has, and `upgrade` brings data of an older `version` to this one; what it returns is validated.
 */
export const settingsDeclarationSchema = z.strictObject({
  version: z.number().int().min(1),
  schema: z.instanceof(z.ZodObject),
  defaults: z.record(z.string(), z.unknown()),
  upgrade: z.custom<(data: unknown, fromVersion: number) => unknown>((value) => typeof value === 'function'),
  /** One of the module's own capabilities: it reads and writes the settings. */
  capability: capabilityKeySchema,
  /** Top-level keys of the schema whose change is announced to staff. */
  announce: z.array(z.string()).optional(),
  /** Keys whose roles get power or exemption from the module: a role id, or a list of them. */
  powerRoles: z.array(z.string()).optional(),
  /** Keys whose roles members get by themselves, and how: such a role takes no capability and no power. */
  selfRoles: z.record(z.string(), z.enum(['join', 'verification', 'panel'])).optional(),
});

export type SettingsDeclaration = z.infer<typeof settingsDeclarationSchema>;

type Issue = readonly [path: (string | number)[], message: string];

function settingsIssues({ settings, capabilities = [] }: ModuleManifestInput): Issue[] {
  if (!settings) return [];
  const { schema, defaults, capability, announce = [], powerRoles = [], selfRoles = {} } = settings;
  const named = [...announce, ...powerRoles, ...Object.keys(selfRoles)];
  const problems = [
    ...(capabilities.some(({ key }) => key === capability) ? [] : [`${capability} is used but not declared`]),
    ...[...new Set(named)]
      .filter((name) => !Object.hasOwn(schema.shape, name))
      .map((name) => `${name} is not in the schema`),
    ...repeated(announce).map((name) => `${name} announced twice`),
    ...(schema.safeParse(defaults).success ? [] : ['the defaults do not match the schema']),
  ];
  return problems.map((message): Issue => [['settings'], message]);
}

function queueIssues(manifest: ModuleManifestInput): Issue[] {
  const queues = manifest.queues ?? [];
  return queues.flatMap((queue, index): Issue[] => {
    const message = queueProblem(manifest.id, queues, queue);
    return message === null ? [] : [[['queues', index], message]];
  });
}

const repeated = (values: readonly string[]) => values.filter((value, index) => values.indexOf(value) !== index);

// Every key belongs to the module, so that two modules can never declare the same one.
function keyIssues(manifest: ModuleManifestInput): Issue[] {
  const belongs = (key: string) => key === manifest.id || key.startsWith(`${manifest.id}.`);
  const commands = (manifest.commands ?? []).map(({ key }) => key);
  const capabilities = (manifest.capabilities ?? []).map(({ key }) => key);
  const actions = (manifest.components ?? []).map(({ action }) => action);
  return [
    ...commands.filter((key) => !belongs(key)).map((key): Issue => [['commands'], `${key} is not of this module`]),
    ...capabilities
      .filter((key) => !belongs(key))
      .map((key): Issue => [['capabilities'], `${key} is not of this module`]),
    ...repeated(commands).map((key): Issue => [['commands'], `${key} declared twice`]),
    ...repeated(capabilities).map((key): Issue => [['capabilities'], `${key} declared twice`]),
    ...repeated(actions).map((action): Issue => [['components'], `${action} declared twice`]),
  ];
}

// A slash command is either run or a group of subcommands, never both.
function treeIssues(manifest: ModuleManifestInput): Issue[] {
  const chat = (manifest.commands ?? []).filter((command) => (command.type ?? 'chat') === 'chat');
  return chat
    .filter(({ key }) => chat.some((other) => other.key.startsWith(`${key}.`)))
    .map(({ key }): Issue => [['commands'], `${key} is both a command and a group`]);
}

function referenceIssues(manifest: ModuleManifestInput): Issue[] {
  const capabilities = new Set((manifest.capabilities ?? []).map(({ key }) => key));
  const commands = new Set((manifest.commands ?? []).map(({ key }) => key));
  const users = [...(manifest.commands ?? []), ...(manifest.components ?? [])];
  return [
    ...Object.entries(manifest.systemOrigins ?? {}).flatMap(([origin, allowed]): Issue[] => [
      ...(origin.startsWith(`${manifest.id}.`) ? [] : [[['systemOrigins'], `${origin} is not of this module`] as Issue]),
      ...allowed
        .filter((key) => !capabilities.has(key))
        .map((key): Issue => [['systemOrigins'], `${key} is used but not declared`]),
    ]),
    ...users.flatMap(({ capability }): Issue[] =>
      capability === undefined || capabilities.has(capability)
        ? []
        : [[['capabilities'], `${capability} is used but not declared`]],
    ),
    ...(manifest.components ?? []).flatMap(({ command }): Issue[] =>
      command === undefined || commands.has(command) ? [] : [[['components'], `${command} is not a command`]],
    ),
  ];
}

/**
 * The part of a module manifest the runtime reads today (docs/contracts/module.md). The module system adds the other
 * fields.
 */
export const moduleManifestSchema = z
  .strictObject({
    id: z.string().regex(MODULE_ID),
    queues: z.array(queueDeclarationSchema).optional(),
    intents: z.array(z.enum(INTENT_NAMES)).optional(),
    capabilities: z.array(capabilityDeclarationSchema).optional(),
    systemOrigins: z.record(z.string().regex(ORIGIN_NAME), z.array(capabilityKeySchema)).optional(),
    commands: z.array(commandDeclarationSchema).optional(),
    components: z.array(componentDeclarationSchema).optional(),
    /** Permissions the features need, for the install link and the diagnostics. */
    botPermissions: permissionNames.optional(),
    settings: settingsDeclarationSchema.optional(),
    /** Who sees /<module> by default. It only hides the command: the runtime check is the one that counts. */
    defaultMemberPermissions: permissionNames.optional(),
    /** Mandatory: a module that holds nothing about people says so. */
    data: moduleDataSchema,
  })
  .superRefine((manifest, context) => {
    const checks = [queueIssues, keyIssues, treeIssues, referenceIssues, settingsIssues];
    const issues = checks.flatMap((check) => check(manifest));
    for (const [path, message] of issues) context.addIssue({ code: 'custom', path, message });
  });

type ModuleManifestInput = {
  id: string;
  queues?: QueueDeclaration[] | undefined;
  capabilities?: CapabilityDeclaration[] | undefined;
  systemOrigins?: Record<string, string[]> | undefined;
  commands?: CommandDeclaration[] | undefined;
  components?: ComponentDeclaration[] | undefined;
  settings?: SettingsDeclaration | undefined;
};

export interface ModuleManifest {
  readonly id: string;
  readonly queues?: readonly QueueDeclaration[];
  readonly intents?: readonly IntentName[];
  readonly capabilities?: readonly CapabilityDeclaration[];
  /** What the module's rules may do without a person: origin (`<module>.<rule>`) to the capabilities it may use. */
  readonly systemOrigins?: Readonly<Record<string, readonly string[]>>;
  readonly commands?: readonly CommandDeclaration[];
  readonly components?: readonly ComponentDeclaration[];
  readonly botPermissions?: readonly string[];
  readonly settings?: SettingsDeclaration;
  readonly defaultMemberPermissions?: readonly string[];
  readonly data: ModuleData;
}
