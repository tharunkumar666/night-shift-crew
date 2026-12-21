import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  classifyTirionResult,
  runTirion,
  stopLeftoverTirion,
  type TirionRunOptions,
} from '../src/tirion.js';

let directory: string;
let worktree: string;
let programPath: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'night tirion edge '));
  worktree = join(directory, 'work tree');
  await mkdir(worktree);
  programPath = join(directory, 'fake.cjs');
  await writeFile(programPath, 'process.exitCode = 0;\n');
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

function options(): TirionRunOptions {
  return {
    worktree,
    prompt: 'prompt',
    resultFile: join(directory, 'result.json'),
    processRecordFile: join(directory, 'process.json'),
    timeoutSeconds: 10,
    providerProfile: 'profile',
    model: 'model',
    environment: { PATH: process.env['PATH'] },
    program: { executable: process.execPath, prefixArgs: [programPath] },
    inspectProcess: async () => undefined,
    stopTree: vi.fn().mockResolvedValue(undefined),
  };
}

describe('Tirion process edge cases', () => {
  it('inspects the real current process and refuses a mismatched timestamp', async () => {
    const recordFile = join(directory, 'current-process.json');
    await writeFile(recordFile, JSON.stringify({
      version: 1,
      pid: process.pid,
      startedAt: '2000-01-01T00:00:00.000Z',
      startTimeVerified: true,
      worktree,
    }));

    expect(await stopLeftoverTirion(recordFile)).toBe('not-matched');
  });

  it('returns a failed result when the program cannot be spawned', async () => {
    const result = await runTirion({
      ...options(),
      program: { executable: join(directory, 'missing tirion.exe') },
    });

    expect(result).toMatchObject({ status: 'failed', exitCode: null, process: undefined });
    expect(result.output).toContain('ENOENT');
  });

  it('records an unverified start time instead of risking a later PID match', async () => {
    const result = await runTirion(options());
    expect(result.status).toBe('success');
    expect(result.process).toMatchObject({ startTimeVerified: false });
    expect(Date.parse(result.process!.startedAt)).not.toBeNaN();
  });

  it('stops the matching child if saving its process record fails', async () => {
    const processRecordFile = join(directory, 'record-directory');
    const stopTree = vi.fn().mockResolvedValue(undefined);

    await expect(runTirion({
      ...options(),
      processRecordFile,
      stopTree,
      inspectProcess: async () => {
        await rm(processRecordFile);
        await mkdir(processRecordFile);
        return '2026-01-02T03:04:05.000Z';
      },
    })).rejects.toThrow();
    expect(stopTree).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed process records without stopping anything', async () => {
    const processRecordFile = join(directory, 'process.json');
    await writeFile(processRecordFile, JSON.stringify({ pid: 123 }));
    const stopTree = vi.fn();
    await expect(stopLeftoverTirion(processRecordFile, { stopTree })).rejects.toThrow(/Invalid Tirion process record/);
    expect(stopTree).not.toHaveBeenCalled();
  });

  it('classifies output patterns without letting warnings override a zero exit', () => {
    expect(classifyTirionResult(1, 'HTTP 429 rate limit')).toBe('usage-limit');
    expect(classifyTirionResult(1, 'expired token')).toBe('sign-in-problem');
    expect(classifyTirionResult(0, 'rate limit warning')).toBe('success');
    expect(classifyTirionResult(2, 'ordinary failure')).toBe('failed');
    expect(classifyTirionResult(2, 'ordinary failure', { outcome: 'usage_limit' })).toBe('usage-limit');
    expect(classifyTirionResult(143, '', { exitClassification: 'usage_limit' })).toBe('timed-out');
  });
});
