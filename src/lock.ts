import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export class CrewLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CrewLockError';
  }
}

export interface CrewLock {
  readonly filePath: string;
  release(): void;
}

export interface LockOptions {
  readonly pid?: number;
  readonly now?: () => number;
  readonly isAlive?: (pid: number) => boolean;
}

interface LockRecord {
  readonly version: 1;
  readonly pid: number;
  readonly token: string;
  readonly createdAt: string;
}

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readRecord(filePath: string): LockRecord | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    if (typeof value !== 'object' || value === null) return undefined;
    const record = value as Partial<LockRecord>;
    if (
      record.version !== 1 || typeof record.pid !== 'number' ||
      !Number.isInteger(record.pid) || record.pid <= 0 ||
      typeof record.token !== 'string' || typeof record.createdAt !== 'string'
    ) return undefined;
    return record as LockRecord;
  } catch {
    return undefined;
  }
}

/** Acquire an atomic pid lock, removing it only when its owner is demonstrably dead. */
export function acquireCrewLock(filePath: string, options: LockOptions = {}): CrewLock {
  const pid = options.pid ?? process.pid;
  const now = options.now ?? Date.now;
  const isAlive = options.isAlive ?? defaultIsAlive;
  const token = randomUUID();
  mkdirSync(dirname(filePath), { recursive: true });

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const record: LockRecord = {
      version: 1,
      pid,
      token,
      createdAt: new Date(now()).toISOString(),
    };
    try {
      writeFileSync(filePath, `${JSON.stringify(record)}\n`, {
        encoding: 'utf8', flag: 'wx', mode: 0o600,
      });
      let released = false;
      return {
        filePath,
        release: () => {
          if (released) return;
          released = true;
          if (readRecord(filePath)?.token === token) rmSync(filePath, { force: true });
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }

    const existing = readRecord(filePath);
    if (existing !== undefined && isAlive(existing.pid)) {
      throw new CrewLockError(`Another night-shift crew is already running with PID ${existing.pid}.`);
    }
    if (existing === undefined) {
      const ageMs = now() - statSync(filePath).mtimeMs;
      if (ageMs < 30_000) {
        throw new CrewLockError('The crew lock is being initialized; try again shortly.');
      }
    }

    // Re-read immediately before removal so a newly replaced live lock is not normally deleted.
    const confirmed = readRecord(filePath);
    if (confirmed?.token !== existing?.token) {
      if (confirmed !== undefined && isAlive(confirmed.pid)) {
        throw new CrewLockError(`Another night-shift crew is already running with PID ${confirmed.pid}.`);
      }
    }
    rmSync(filePath, { force: true });
  }
  throw new CrewLockError('Could not acquire the crew lock after clearing stale state.');
}
