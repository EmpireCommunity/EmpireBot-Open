import {
  MAX_JOB_RETENTION_SECONDS,
  type ModuleManifest,
  moduleManifestSchema,
  type QueueOptions,
} from '@empirecommunity/bot-contracts';

export interface EffectiveQueueOptions {
  readonly retryLimit: number;
  readonly retryDelay: number;
  readonly retryBackoff: boolean;
  readonly expireInSeconds: number;
  readonly retentionSeconds: number;
  readonly deleteAfterSeconds: number;
  readonly deadLetter: string | null;
}

export interface EffectiveQueue {
  readonly name: string;
  readonly policy: NonNullable<QueueOptions['policy']>;
  readonly options: EffectiveQueueOptions;
}

export class ManifestError extends Error {
  readonly code = 'invalid_manifest';
  readonly context: Readonly<Record<string, string>>;

  constructor(moduleId: string, problem: string) {
    super(`invalid module manifest ${moduleId}: ${problem}`);
    this.name = 'ManifestError';
    this.context = { moduleId };
  }
}

// Every option is written out: updateQueue only changes what it is given, so an option removed from a manifest has to
// go back to its default.
function effective(name: string, declared: QueueOptions = {}): EffectiveQueue {
  const {
    policy = 'standard',
    retryLimit = 2,
    retryDelay = 0,
    retryBackoff = false,
    expireInSeconds = 15 * 60,
    retentionSeconds = MAX_JOB_RETENTION_SECONDS,
    deleteAfterSeconds = MAX_JOB_RETENTION_SECONDS,
    deadLetter = null,
  } = declared;
  return {
    name,
    policy,
    options: {
      retryLimit,
      retryDelay,
      retryBackoff,
      expireInSeconds,
      retentionSeconds,
      deleteAfterSeconds,
      deadLetter,
    },
  };
}

/** Dead letter queues first: a queue can only point at one that exists. The schema has refused cycles. */
function deadLettersFirst(queues: readonly EffectiveQueue[]): EffectiveQueue[] {
  const ordered = new Map<string, EffectiveQueue>();
  const add = (queue: EffectiveQueue): void => {
    const target = queues.find(({ name }) => name === queue.options.deadLetter);
    if (target) add(target);
    ordered.set(queue.name, queue);
  };
  queues.forEach(add);
  return [...ordered.values()];
}

/**
 * The queues of the installed modules, validated and in creation order. Any invalid manifest or repeated module id
 * stops the process (docs/contracts/module.md, "Boot checks").
 */
export function collectQueues(manifests: readonly ModuleManifest[]): EffectiveQueue[] {
  const ids = new Set<string>();
  return manifests.flatMap((manifest) => {
    const parsed = moduleManifestSchema.safeParse(manifest);
    if (!parsed.success) {
      const where = parsed.error.issues.map((issue) => `${issue.path.join('.')} ${issue.message}`).join('; ');
      throw new ManifestError(String(manifest.id), where);
    }
    if (ids.has(parsed.data.id)) throw new ManifestError(parsed.data.id, 'module id used twice');
    ids.add(parsed.data.id);
    return deadLettersFirst((parsed.data.queues ?? []).map((queue) => effective(queue.name, queue.options)));
  });
}
