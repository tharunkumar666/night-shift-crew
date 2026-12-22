import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { localNightId, resolveActiveNight } from '../src/night.js';

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'night-identity-'));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe('active night identity', () => {
  it('uses the local start time and resumes the original startedAt and deadline', async () => {
    const started = new Date(2026, 0, 2, 23, 30, 15, 250);
    const config = loadConfig({ STATE_DIRECTORY: directory, RUN_DURATION_MS: '1000' });

    const first = await resolveActiveNight(config, started.getTime());
    expect(first.id).toBe('2026-01-02T23-30-15-250');
    expect(first.id).toBe(localNightId(started));
    expect(first.startedAt).toBe(started.toISOString());
    expect(first.deadline).toBe(new Date(started.getTime() + 1000).toISOString());
    expect(JSON.parse(await readFile(join(directory, 'current-night.json'), 'utf8'))).toEqual(first);

    const changedConfig = loadConfig({ STATE_DIRECTORY: directory, RUN_DURATION_MS: '999999' });
    const resumed = await resolveActiveNight(changedConfig, started.getTime() + 500);
    expect(resumed).toEqual(first);

    const next = await resolveActiveNight(changedConfig, Date.parse(first.deadline));
    expect(next.id).not.toBe(first.id);
    expect(next.startedAt).toBe(first.deadline);
    expect(next.deadline).toBe(new Date(Date.parse(first.deadline) + 999999).toISOString());
  });

  it('rejects an invalid active-night record instead of resuming unknown state', async () => {
    await writeFile(join(directory, 'current-night.json'), 'null');
    const config = loadConfig({ STATE_DIRECTORY: directory });

    await expect(resolveActiveNight(config, Date.now())).rejects.toThrow('Current-night record is invalid.');
  });
});
