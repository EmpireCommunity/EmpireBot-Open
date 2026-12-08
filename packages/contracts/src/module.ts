import { z } from 'zod';

/** Longest a job may wait or be kept after it ends (docs/contracts/data.md: jobs, 7 days). */
export const MAX_JOB_RETENTION_SECONDS = 7 * 24 * 60 * 60;

const MODULE_ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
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

/**
 * The part of a module manifest the runtime reads today (docs/contracts/module.md). The module system adds the other
 * fields.
 */
export const moduleManifestSchema = z
  .strictObject({
    id: z.string().regex(MODULE_ID),
    queues: z.array(queueDeclarationSchema).optional(),
  })
  .superRefine((manifest, context) => {
    const queues = manifest.queues ?? [];
    for (const [index, queue] of queues.entries()) {
      const message = queueProblem(manifest.id, queues, queue);
      if (message !== null) context.addIssue({ code: 'custom', path: ['queues', index], message });
    }
  });

export interface ModuleManifest {
  readonly id: string;
  readonly queues?: readonly QueueDeclaration[];
}
