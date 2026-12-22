import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CrewConfig } from './config.js';
import { atomicWriteFile } from './store.js';

export interface ActiveNight {
  readonly version: 1;
  readonly id: string;
  readonly startedAt: string;
  readonly deadline: string;
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

/** Filesystem-safe local start time; unlike an ISO timestamp, this never uses the UTC date. */
export function localNightId(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}-${pad(date.getMilliseconds(), 3)}`;
}

export function currentNightPath(config: CrewConfig): string {
  return join(config.run.stateDirectory, 'current-night.json');
}

function parseNight(value: unknown): ActiveNight | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const night = value as Partial<ActiveNight>;
  if (
    night.version !== 1 || typeof night.id !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}$/.test(night.id) ||
    typeof night.startedAt !== 'string' || !Number.isFinite(Date.parse(night.startedAt)) ||
    typeof night.deadline !== 'string' || !Number.isFinite(Date.parse(night.deadline))
  ) return undefined;
  return night as ActiveNight;
}

async function readCurrentNight(config: CrewConfig): Promise<ActiveNight | undefined> {
  let contents: string;
  try {
    contents = await readFile(currentNightPath(config), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const night = parseNight(JSON.parse(contents));
  if (night === undefined) throw new Error('Current-night record is invalid.');
  return night;
}

/** Resume an unexpired night unchanged, or atomically create a new local-time night. */
export async function resolveActiveNight(config: CrewConfig, nowMs: number): Promise<ActiveNight> {
  const current = await readCurrentNight(config);
  if (current !== undefined && nowMs < Date.parse(current.deadline)) return current;

  const started = new Date(nowMs);
  const night: ActiveNight = {
    version: 1,
    id: localNightId(started),
    startedAt: started.toISOString(),
    deadline: new Date(nowMs + config.run.durationMs).toISOString(),
  };
  await atomicWriteFile(currentNightPath(config), `${JSON.stringify(night, null, 2)}\n`);
  return night;
}
