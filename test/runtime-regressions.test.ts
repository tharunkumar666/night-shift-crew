import { mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildChildEnv, type ChildProgram } from '../src/child-env.js';
import { REDACTED, redactSecrets, redactText } from '../src/log.js';
import { Store, atomicWriteFile } from '../src/store.js';

describe('review runtime regressions', () => {
  it('keeps real run logs trackable while ignoring demo output and internal state', async () => {
    const contents = await readFile(new URL('../.gitignore', import.meta.url), 'utf8');
    const patterns = contents.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#'));

    expect(patterns).not.toContain('runs/');
    expect(patterns).toContain('demo-runs/');
    expect(patterns).toContain('.state/');
  });

  it('passes Tirion settings paths to Tirion only', () => {
    const source = { TIRION_SETTINGS_PATH: 'settings.toml', TIRION_HOME: 'tirion-home' };
    expect(buildChildEnv('tirion', source)).toEqual(source);

    const otherPrograms: ChildProgram[] = ['test', 'sonar', 'github', 'omega'];
    for (const program of otherPrograms) {
      expect(buildChildEnv(program, source)).toEqual({});
    }
  });

  it('preserves numeric token counts while still redacting real tokens', () => {
    expect(redactSecrets({
      inputTokens: 100,
      outputTokens: 25,
      totalTokens: 125,
      input_tokens: 100,
      inputTokensText: '100',
      token: 123456,
      accessToken: 'real-token',
    })).toEqual({
      inputTokens: 100,
      outputTokens: 25,
      totalTokens: 125,
      input_tokens: 100,
      inputTokensText: REDACTED,
      token: REDACTED,
      accessToken: REDACTED,
    });

    const message = redactText('inputTokens=100 outputTokens: 25 totalTokens=125 accessToken=real-token');
    expect(message).toContain('inputTokens=100');
    expect(message).toContain('outputTokens: 25');
    expect(message).toContain('totalTokens=125');
    expect(message).not.toContain('real-token');
  });
});

describe('review store regressions', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'night-store-review-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  it('uses an ignored .state directory by default', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue(directory);
    const store = new Store();
    await store.saveCheckpoint('job', { step: 'fix' });
    await store.finishJob('job', { status: 'ready' });

    expect(JSON.parse(await readFile(join(directory, '.state', 'checkpoints', 'job.json'), 'utf8')).runId).toBe('job');
    expect(JSON.parse(await readFile(join(directory, '.state', 'finished-jobs', 'job.json'), 'utf8')).jobId).toBe('job');
  });

  it.each(['EPERM', 'EACCES', 'EBUSY'])('retries %s rename locks with short backoff', async (code) => {
    const lockError = Object.assign(new Error('locked'), { code });
    const renameFile = vi.fn<typeof rename>();
    renameFile.mockRejectedValueOnce(lockError)
      .mockRejectedValueOnce(lockError)
      .mockRejectedValueOnce(lockError)
      .mockResolvedValueOnce(undefined);
    const sleep = vi.fn().mockResolvedValue(undefined);

    await atomicWriteFile(join(directory, 'checkpoint.json'), 'contents', { renameFile, sleep });

    expect(renameFile).toHaveBeenCalledTimes(4);
    expect(sleep.mock.calls).toEqual([[25], [50], [100]]);
  });

  it('does not retry a non-lock rename failure', async () => {
    const failure = Object.assign(new Error('disk failure'), { code: 'EIO' });
    const renameFile = vi.fn<typeof rename>().mockRejectedValue(failure);
    const sleep = vi.fn();

    await expect(atomicWriteFile(join(directory, 'checkpoint.json'), 'contents', { renameFile, sleep }))
      .rejects.toBe(failure);
    expect(renameFile).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});
