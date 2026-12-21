import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopLeftoverTirion, type TirionProcessRecord } from '../src/tirion.js';

let directory: string;
let recordFile: string;
const startedAt = '2026-01-02T03:04:05.000Z';
const record: TirionProcessRecord = {
  version: 1,
  pid: 4321,
  startedAt,
  startTimeVerified: true,
  worktree: 'work tree',
};

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'night recovery '));
  recordFile = join(directory, 'process.json');
  await writeFile(recordFile, JSON.stringify(record));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe('stopLeftoverTirion', () => {
  it('stops the tree once only when PID and start time still match', async () => {
    const stopTree = vi.fn().mockResolvedValue(undefined);
    const inspectProcess = vi.fn().mockResolvedValue(startedAt);

    expect(await stopLeftoverTirion(recordFile, { inspectProcess, stopTree })).toBe('stopped');
    expect(inspectProcess).toHaveBeenCalledWith(record.pid);
    expect(stopTree).toHaveBeenCalledWith(record.pid);
    expect(await stopLeftoverTirion(recordFile, { inspectProcess, stopTree })).toBe('not-found');
    expect(stopTree).toHaveBeenCalledTimes(1);
  });

  it('never stops a reused PID with a different start time', async () => {
    const stopTree = vi.fn();
    expect(await stopLeftoverTirion(recordFile, {
      inspectProcess: async () => '2026-02-03T04:05:06.000Z', stopTree,
    })).toBe('not-matched');
    expect(stopTree).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(recordFile, 'utf8'))).toEqual(record);
  });

  it('never stops from an unverified start time', async () => {
    await writeFile(recordFile, JSON.stringify({ ...record, startTimeVerified: false }));
    const inspectProcess = vi.fn();
    const stopTree = vi.fn();
    expect(await stopLeftoverTirion(recordFile, { inspectProcess, stopTree })).toBe('not-matched');
    expect(inspectProcess).not.toHaveBeenCalled();
    expect(stopTree).not.toHaveBeenCalled();
  });

  it('clears a record when the original process no longer exists', async () => {
    const stopTree = vi.fn();
    expect(await stopLeftoverTirion(recordFile, { inspectProcess: async () => undefined, stopTree })).toBe('not-found');
    expect(stopTree).not.toHaveBeenCalled();
    await expect(readFile(recordFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
