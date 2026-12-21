import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TirionProcessRecord, TirionRunOptions, TirionStatus } from '../src/tirion.js';
import { runTirion } from '../src/tirion.js';

let directory: string;
let worktree: string;
let programPath: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'night tirion '));
  worktree = join(directory, 'work tree');
  await mkdir(worktree);
  programPath = join(directory, 'fake tirion.cjs');
  await writeFile(programPath, `
    const fs = require('node:fs');
    const [logPath, scenario, ...args] = process.argv.slice(2);
    fs.appendFileSync(logPath, JSON.stringify({ args, cwd: process.cwd(), env: {
      aws: process.env.AWS_BEARER_TOKEN_BEDROCK === 'allowed-test-secret',
      sonar: process.env.SONAR_TOKEN !== undefined,
      github: process.env.GITHUB_TOKEN !== undefined,
      omega: process.env.OMEGA_API_KEY !== undefined,
      settings: process.env.TIRION_SETTINGS_PATH,
    } }) + '\\n');
    const value = (flag) => args[args.indexOf(flag) + 1];
    if (scenario === 'success') {
      fs.writeFileSync(value('--result-file'), JSON.stringify({
        model: 'result-model', usage: { inputTokens: 12, outputTokens: 5 }, costUsd: 0.25,
      }));
    }
    if (scenario === 'usage') process.stderr.write('usage limit reached');
    if (scenario === 'signin') process.stderr.write('authentication failed');
    process.exitCode = { success: 0, noresult: 0, failed: 2, timeout: 143, connection: 75, usage: 1, signin: 1 }[scenario];
  `);
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

function options(scenario: string, onProcessStart?: TirionRunOptions['onProcessStart']): TirionRunOptions {
  return {
    worktree,
    prompt: 'Fix this issue with spaces',
    resultFile: join(directory, 'result file.json'),
    processRecordFile: join(directory, 'process record.json'),
    timeoutSeconds: 30,
    providerProfile: 'test-profile',
    model: 'requested-model',
    environment: {
      PATH: process.env['PATH'],
      AWS_BEARER_TOKEN_BEDROCK: 'allowed-test-secret',
      SONAR_TOKEN: 'forbidden-test-secret',
      GITHUB_TOKEN: 'forbidden-test-secret',
      OMEGA_API_KEY: 'forbidden-test-secret',
      TIRION_SETTINGS_PATH: 'settings path',
    },
    program: { executable: process.execPath, prefixArgs: [programPath, join(directory, 'calls.log'), scenario] },
    inspectProcess: async () => '2026-01-02T03:04:05.000Z',
    stopTree: vi.fn().mockResolvedValue(undefined),
    ...(onProcessStart === undefined ? {} : { onProcessStart }),
  };
}

describe('runTirion', () => {
  it('uses exact arguments, isolated env, a process record, and result metrics in paths with spaces', async () => {
    let savedRecord: TirionProcessRecord | undefined;
    const result = await runTirion(options('success', async (record) => {
      savedRecord = record;
      expect(JSON.parse(await readFile(join(directory, 'process record.json'), 'utf8'))).toEqual(record);
    }));

    expect(result.output).toBe('');
    expect(result).toMatchObject({
      status: 'success', exitCode: 0, model: 'result-model', costUsd: 0.25,
      tokenCounts: { input: 12, output: 5, total: 17 },
      process: { startedAt: '2026-01-02T03:04:05.000Z', startTimeVerified: true },
    });
    expect(savedRecord?.pid).toBeTypeOf('number');
    const call = JSON.parse(await readFile(join(directory, 'calls.log'), 'utf8'));
    expect(call.cwd).toBe(worktree);
    expect(call.env).toEqual({ aws: true, sonar: false, github: false, omega: false, settings: 'settings path' });
    expect(call.args).toEqual([
      '--prompt', 'Fix this issue with spaces', '--cd', worktree, '--access', 'workspace',
      '--prompt-permission-mode', 'fail-on-ask', '--timeout', '30', '--result-file', join(directory, 'result file.json'),
      '--build-provider-profile', 'test-profile', '--build-base-model', 'requested-model',
    ]);
    await expect(readFile(join(directory, 'process record.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    ['failed', 2, 'failed'],
    ['timeout', 143, 'timed-out'],
    ['connection', 75, 'connection-lost'],
    ['usage', 1, 'usage-limit'],
    ['signin', 1, 'sign-in-problem'],
  ] as const)('classifies fake Tirion scenario %s', async (scenario, exitCode, status) => {
    const result = await runTirion(options(scenario));
    expect(result).toMatchObject({ status: status as TirionStatus, exitCode });
  });

  it('does not reuse stale result metrics on a second run', async () => {
    const resultFile = join(directory, 'result file.json');
    await writeFile(resultFile, JSON.stringify({ model: 'stale-model', costUsd: 99 }));
    const result = await runTirion(options('noresult'));
    expect(result).toMatchObject({ status: 'success', model: 'requested-model', tokenCounts: undefined, costUsd: undefined });
  });

  it('rejects an invalid time limit before starting a process', async () => {
    await expect(runTirion({ ...options('success'), timeoutSeconds: 0 })).rejects.toThrow(/positive integer/);
    await expect(readFile(join(directory, 'calls.log'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
