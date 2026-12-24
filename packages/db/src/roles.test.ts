import { describe, expect, it } from 'vitest';

import { loudLogSettings } from './roles.js';

describe('the log settings of the database', () => {
  it('names those that would write a row into the log', async () => {
    const value: Record<string, string> = {
      log_error_verbosity: 'default',
      log_min_error_statement: 'panic',
      log_parameter_max_length: '-1',
      log_parameter_max_length_on_error: '0',
    };
    const db = {
      query: async (_text: string, [names]: unknown[]) => ({
        rows: (names as string[]).map((name) => ({ name, value: value[name] })),
      }),
    };

    expect(await loudLogSettings(db as never)).toEqual(['log_error_verbosity', 'log_parameter_max_length']);
  });
});
