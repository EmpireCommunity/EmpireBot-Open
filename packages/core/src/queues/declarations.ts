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

  /** `where` names the queue and option at fault: it is what the log of a failed start shows. */
  constructor(moduleId: string, problem: string, where: Readonly<{ queue?: string; option?: string }> = {}) {
    super(`invalid module manifest ${moduleId}: ${problem}`);
    this.name = 'ManifestError';
    this.context = { moduleId, ...where };
  }
}

type Issue = NonNullable<ReturnType<typeof moduleManifestSchema.safeParse>['error']>['issues'][number];

/** The queue and option an issue is about, read from its path: queues, index, options, option. */
function locate(manifest: ModuleManifest, issue: Issue): { queue?: string; option?: string } {
  const [list, index, , field] = issue.path;
  if (list !== 'queues' || typeof index !== 'number') return {};
  const queue = manifest.queues?.[index]?.name;
  const option = issue.code === 'unrecognized_keys' ? issue.keys[0] : field;
  return {
    ...(typeof queue === 'string' ? { queue } : {}),
    ...(typeof option === 'string' ? { option } : {}),
  };
}

function describeIssue(manifest: ModuleManifest, issue: Issue): string {
  const { queue, option } = locate(manifest, issue);
  const subject = [queue && `queue ${queue}`, option && `option ${option}`].filter(Boolean).join(' ');
  return `${subject || issue.path.join('.')}: ${issue.message}`;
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
  const queues = manifests.flatMap((manifest) => {
    const parsed = moduleManifestSchema.safeParse(manifest);
    if (!parsed.success) {
      const { issues } = parsed.error;
      const problem = issues.map((issue) => describeIssue(manifest, issue)).join('; ');
      const first = issues[0];
      throw new ManifestError(String(manifest.id), problem, first ? locate(manifest, first) : {});
    }
    if (ids.has(parsed.data.id)) throw new ManifestError(parsed.data.id, 'module id used twice');
    ids.add(parsed.data.id);
    return deadLettersFirst((parsed.data.queues ?? []).map((queue) => effective(queue.name, queue.options)));
  });
  checkOrigins(manifests);
  return queues;
}

// A rule may use a capability of another module, which has to be installed.
function checkOrigins(manifests: readonly ModuleManifest[]): void {
  const declared = new Set(manifests.flatMap(({ capabilities = [] }) => capabilities.map(({ key }) => key)));
  for (const { id, systemOrigins = {} } of manifests) {
    const missing = Object.values(systemOrigins).flat().find((key) => !declared.has(key));
    if (missing !== undefined) throw new ManifestError(id, `${missing} is used by a rule but no module declares it`);
  }
}
