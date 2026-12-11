/** Exit code of a configuration error (sysexits EX_CONFIG). */
export const EXIT_CONFIG = 78;

export interface ConfigProblem {
  /** Name of the environment key. Never a value. */
  readonly key: string;
  readonly reason: string;
}

export class ConfigError extends Error {
  readonly problems: readonly ConfigProblem[];

  constructor(processName: string, problems: readonly ConfigProblem[]) {
    const list = problems.map(({ key, reason }) => `${key}: ${reason}`).join('; ');
    super(`invalid configuration for ${processName}: ${list}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}
