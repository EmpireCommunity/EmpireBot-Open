import { z } from 'zod';

import {
  type CapabilityDeclaration,
  capabilityDeclarationSchema,
  type CommandDeclaration,
  commandDeclarationSchema,
  type ComponentDeclaration,
  componentDeclarationSchema,
} from './commands.js';
import { INTENT_NAMES, type IntentName } from './intents.js';

/** Longest a job may wait or be kept after it ends (docs/contracts/data.md: jobs, 7 days). */
export const MAX_JOB_RETENTION_SECONDS = 7 * 24 * 60 * 60;

const MODULE_ID = /^(?=.{1,32}$)[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const QUEUE_NAME = /^[a-z][a-z0-9-]*\.[a-z0-9-]+$/;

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

type Issue = readonly [path: (string | number)[], message: string];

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
    commands: z.array(commandDeclarationSchema).optional(),
    components: z.array(componentDeclarationSchema).optional(),
    /** Who sees /<module> by default. It only hides the command: the runtime check is the one that counts. */
    defaultMemberPermissions: z.array(z.string().regex(/^[A-Za-z]{1,64}$/)).optional(),
  })
  .superRefine((manifest, context) => {
    const issues = [queueIssues, keyIssues, treeIssues, referenceIssues].flatMap((check) => check(manifest));
    for (const [path, message] of issues) context.addIssue({ code: 'custom', path, message });
  });

type ModuleManifestInput = {
  id: string;
  queues?: QueueDeclaration[] | undefined;
  capabilities?: CapabilityDeclaration[] | undefined;
  commands?: CommandDeclaration[] | undefined;
  components?: ComponentDeclaration[] | undefined;
};

export interface ModuleManifest {
  readonly id: string;
  readonly queues?: readonly QueueDeclaration[];
  readonly intents?: readonly IntentName[];
  readonly capabilities?: readonly CapabilityDeclaration[];
  readonly commands?: readonly CommandDeclaration[];
  readonly components?: readonly ComponentDeclaration[];
  readonly defaultMemberPermissions?: readonly string[];
}
