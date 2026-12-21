import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Store, atomicWriteFile } from '../src/store.js';

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'night-store-'));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe('atomicWriteFile', () => {
  it('replaces complete files and leaves no temporary siblings', async () => {
    const path = join(directory, 'nested', 'checkpoint.json');
    await atomicWriteFile(path, 'first');
    await atomicWriteFile(path, 'second');
    expect(await readFile(path, 'utf8')).toBe('second');
    expect(await readdir(join(directory, 'nested'))).toEqual(['checkpoint.json']);
  });

  it('cleans up its temporary file when rename fails', async () => {
    const path = join(directory, 'destination');
    await mkdir(path);
    await expect(atomicWriteFile(path, 'contents')).rejects.toThrow();
    expect((await readdir(directory)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
});

describe('Store', () => {
  it('round-trips checkpoints for issue identifiers that are not safe filenames', async () => {
    const store = new Store(directory, () => new Date('2026-01-02T03:04:05.000Z'));
    await store.saveCheckpoint('owner/repo:javascript:S123', { step: 'fix', value: 42 });
    expect(await store.loadCheckpoint('owner/repo:javascript:S123')).toEqual({
      version: 1,
      runId: 'owner/repo:javascript:S123',
      savedAt: '2026-01-02T03:04:05.000Z',
      checkpoint: { step: 'fix', value: 42 },
    });
  });

  it('returns absence for missing checkpoints and finished jobs', async () => {
    const store = new Store(directory);
    expect(await store.loadCheckpoint('missing')).toBeUndefined();
    expect(await store.loadLatestCheckpoint()).toBeUndefined();
    expect(await store.loadFinishedJob('missing')).toBeUndefined();
    expect(await store.listFinishedJobs()).toEqual([]);
    expect(await store.isJobFinished('missing')).toBe(false);
  });

  it('loads only the latest checkpoint', async () => {
    const times = ['2026-01-02T03:04:05.000Z', '2026-01-02T04:04:05.000Z'];
    const store = new Store(directory, () => new Date(times.shift()!));
    await store.saveCheckpoint('older', { step: 1 });
    await store.saveCheckpoint('newer', { step: 2 });
    expect((await store.loadLatestCheckpoint())?.runId).toBe('newer');
    await writeFile(join(directory, 'checkpoints', 'ignored.tmp'), 'partial');
    expect((await store.loadLatestCheckpoint())?.runId).toBe('newer');
  });

  it('records finished jobs and can remove a checkpoint only after recording it', async () => {
    const store = new Store(directory, () => new Date('2026-01-02T03:04:05.000Z'));
    await store.saveCheckpoint('job', { step: 'record' });
    await store.finishJob('job', { status: 'dropped', reason: 'tests failed' });
    await store.deleteCheckpoint('job');

    expect(await store.isJobFinished('job')).toBe(true);
    expect(await store.loadCheckpoint('job')).toBeUndefined();
    expect(await store.listFinishedJobs()).toEqual([{
      version: 1,
      jobId: 'job',
      finishedAt: '2026-01-02T03:04:05.000Z',
      result: { status: 'dropped', reason: 'tests failed' },
    }]);
  });

  it('sorts finished jobs by completion time', async () => {
    const store = new Store(directory);
    await store.finishJob('later', null);
    await new Store(directory, () => new Date('2000-01-01T00:00:00.000Z')).finishJob('earlier', null);
    expect((await store.listFinishedJobs()).map((record) => record.jobId)).toEqual(['earlier', 'later']);
  });

  it('rejects malformed JSON and mismatched envelopes instead of resuming them', async () => {
    const store = new Store(directory);
    await mkdir(join(directory, 'checkpoints'), { recursive: true });
    await writeFile(join(directory, 'checkpoints', 'bad.json'), '{');
    await expect(store.loadCheckpoint('bad')).rejects.toThrow(/invalid/);

    await writeFile(join(directory, 'checkpoints', 'expected.json'), JSON.stringify({
      version: 1, runId: 'other', savedAt: 'date', checkpoint: {},
    }));
    await expect(store.loadCheckpoint('expected')).rejects.toThrow(/mismatched/);
  });

  it('rejects invalid identifiers', async () => {
    const store = new Store(directory);
    await expect(store.saveCheckpoint('', {})).rejects.toThrow(/non-empty/);
    await expect(store.finishJob('bad\0id', {})).rejects.toThrow(/null bytes/);
  });
});
