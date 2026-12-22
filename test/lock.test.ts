import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireCrewLock, CrewLockError } from '../src/lock.js';

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'night-lock-'));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe('crew lock', () => {
  it('excludes a second crew and releases only its own lock', async () => {
    const path = join(directory, 'crew.lock');
    const first = acquireCrewLock(path, { pid: 100, isAlive: () => true });
    expect(() => acquireCrewLock(path, { pid: 200, isAlive: () => true })).toThrow(CrewLockError);

    await writeFile(path, JSON.stringify({ version: 1, pid: 200, token: 'replacement', createdAt: '' }));
    first.release();
    expect(JSON.parse(await readFile(path, 'utf8')).token).toBe('replacement');
  });

  it('clears a stale lock whose process is dead and can be reacquired after release', async () => {
    const path = join(directory, 'crew.lock');
    await writeFile(path, JSON.stringify({ version: 1, pid: 999, token: 'dead', createdAt: '2020-01-01' }));
    const lock = acquireCrewLock(path, { pid: 100, isAlive: (pid) => pid === 100 });
    expect(JSON.parse(await readFile(path, 'utf8')).pid).toBe(100);
    lock.release();
    lock.release();
    const next = acquireCrewLock(path, { pid: 100, isAlive: () => true });
    next.release();
  });

  it('uses the operating-system pid check for a live default owner', () => {
    const path = join(directory, 'crew.lock');
    const first = acquireCrewLock(path);
    expect(() => acquireCrewLock(path)).toThrow(/already running/);
    first.release();
  });

  it('does not break a newly initialized unreadable lock but clears an old one', async () => {
    const path = join(directory, 'crew.lock');
    await writeFile(path, 'partial');
    expect(() => acquireCrewLock(path)).toThrow(/being initialized/);

    await utimes(path, new Date(0), new Date(0));
    const lock = acquireCrewLock(path);
    expect(JSON.parse(await readFile(path, 'utf8')).pid).toBe(process.pid);
    lock.release();
  });
});
