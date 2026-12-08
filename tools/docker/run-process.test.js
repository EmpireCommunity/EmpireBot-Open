// docker/run-process.sh, with `sleep` and `date` replaced by fakes on PATH: nothing here waits for real time.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../../docker/run-process.sh', import.meta.url));

let folder = '';

/** @param {string} name @param {string} body */
function script(name, body) {
  writeFileSync(join(folder, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

/** @param {string} name */
function lines(name) {
  const file = join(folder, name);
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
}

/** The process under the wrapper ends as the plan says: one "exit-code seconds-it-ran" per start. */
function plan(/** @type {[number, number][]} */ ...runs) {
  writeFileSync(join(folder, 'plan'), runs.map(([code, seconds]) => `${code} ${seconds}\n`).join(''));
}

function run() {
  return spawnSync('/bin/sh', [SCRIPT, join(folder, 'app')], {
    env: { PATH: `${folder}:/usr/bin:/bin`, FAKE: folder },
    encoding: 'utf8',
    timeout: 20_000,
  });
}

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'run-process-'));
  writeFileSync(join(folder, 'clock'), '1000\n');
  script('date', 'cat "$FAKE/clock"');
  script('sleep', 'echo "$1" >>"$FAKE/sleeps"\nif [ -f "$FAKE/stop-during-wait" ]; then kill -TERM "$PPID"; fi');
  script(
    'app',
    [
      'echo start >>"$FAKE/starts"',
      'read -r code seconds <"$FAKE/plan"',
      'sed -i 1d "$FAKE/plan"',
      'echo $(($(cat "$FAKE/clock") + seconds)) >"$FAKE/clock"',
      'exit "$code"',
    ].join('\n'),
  );
});

afterEach(() => rmSync(folder, { recursive: true, force: true }));

describe('docker/run-process.sh', () => {
  test('doubles the wait from 90 s up to 30 min while failures repeat', () => {
    plan([1, 0], [1, 0], [137, 0], [1, 0], [1, 0], [1, 0], [1, 0], [78, 0]);

    run();

    expect(lines('sleeps')).toEqual(['90', '180', '360', '720', '1440', '1800', '1800', 'infinity']);
    expect(lines('starts')).toHaveLength(8);
  });

  test.each([
    { seconds: 599, next: '360' },
    { seconds: 600, next: '90' },
  ])('after a run of $seconds s the next wait is $next s', ({ seconds, next }) => {
    plan([1, 0], [1, 0], [1, seconds], [78, 0]);

    run();

    expect(lines('sleeps')).toEqual(['90', '180', next, 'infinity']);
  });

  test('counts an exit code 0 that nobody asked for as a failure', () => {
    plan([0, 0], [78, 0]);

    run();

    expect(lines('sleeps')).toEqual(['90', 'infinity']);
  });

  test('holds a refused configuration without starting the process again', () => {
    plan([78, 0]);

    run();

    expect(lines('sleeps')).toEqual(['infinity']);
    expect(lines('starts')).toHaveLength(1);
  });

  test('passes a stop on, keeps the exit code of the process and does not start it again', () => {
    script('app', "trap 'exit 3' TERM\nkill -TERM \"$PPID\"\ni=0\nwhile [ $i -lt 5000000 ]; do i=$((i + 1)); done\nexit 9");

    const result = run();

    expect(result.status).toBe(3);
    expect(lines('sleeps')).toEqual([]);
  });

  test('a stop during a wait ends it at once', () => {
    writeFileSync(join(folder, 'stop-during-wait'), '');
    plan([1, 0]);

    const result = run();

    expect(result.signal).toBe('SIGTERM');
    expect(lines('starts')).toHaveLength(1);
  });
});
