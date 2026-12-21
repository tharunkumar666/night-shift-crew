import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export interface CheckpointRecord<T = unknown> {
  readonly version: 1;
  readonly runId: string;
  readonly savedAt: string;
  readonly checkpoint: T;
}

export interface FinishedJobRecord<T = unknown> {
  readonly version: 1;
  readonly jobId: string;
  readonly finishedAt: string;
  readonly result: T;
}

export interface AtomicWriteFileOptions {
  readonly renameFile?: typeof rename;
  readonly sleep?: (delayMs: number) => Promise<void>;
}

const RENAME_RETRY_DELAYS_MS = [25, 50, 100] as const;
const RETRYABLE_RENAME_ERRORS = new Set(['EPERM', 'EACCES', 'EBUSY']);
const defaultSleep = (delayMs: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, delayMs));

async function renameWithRetry(source: string, destination: string, options: AtomicWriteFileOptions): Promise<void> {
  const renameFile = options.renameFile ?? rename;
  const sleep = options.sleep ?? defaultSleep;

  for (let attempt = 0; ; attempt += 1) {
    try {
      await renameFile(source, destination);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const delayMs = RENAME_RETRY_DELAYS_MS[attempt];
      if (delayMs === undefined || code === undefined || !RETRYABLE_RENAME_ERRORS.has(code)) {
        throw error;
      }
      await sleep(delayMs);
    }
  }
}

/** Write a complete sibling temporary file, flush it, then atomically rename it over the destination. */
export async function atomicWriteFile(
  filePath: string,
  contents: string,
  options: AtomicWriteFileOptions = {},
): Promise<void> {
  const directory = dirname(filePath);
  await mkdir(directory, { recursive: true });
  const temporaryPath = join(
    directory,
    `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`,
  );

  try {
    const handle = await open(temporaryPath, 'wx', 0o600);
    try {
      await handle.writeFile(contents, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameWithRetry(temporaryPath, filePath, options);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function atomicWriteJson(filePath: string, value: unknown): Promise<void> {
  const serialized = JSON.stringify(value, null, 2);
  if (serialized === undefined) {
    throw new TypeError('A stored value must be JSON serializable.');
  }
  await atomicWriteFile(filePath, `${serialized}\n`);
}

async function readJson<T>(filePath: string): Promise<T | undefined> {
  let contents: string;
  try {
    contents = await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }

  try {
    return JSON.parse(contents) as T;
  } catch (error) {
    throw new Error(`Stored JSON is invalid: ${filePath}`, { cause: error });
  }
}

function identifierFile(group: string, identifier: string): string {
  if (identifier.length === 0 || identifier.includes('\0')) {
    throw new Error('A non-empty identifier without null bytes is required.');
  }
  return join(group, `${encodeURIComponent(identifier)}.json`);
}

export class Store {
  readonly #rootDirectory: string;
  readonly #now: () => Date;

  constructor(rootDirectory = join(process.cwd(), '.state'), now: () => Date = () => new Date()) {
    this.#rootDirectory = rootDirectory;
    this.#now = now;
  }

  async saveCheckpoint<T>(runId: string, checkpoint: T): Promise<CheckpointRecord<T>> {
    const record: CheckpointRecord<T> = {
      version: 1,
      runId,
      savedAt: this.#now().toISOString(),
      checkpoint,
    };
    await atomicWriteJson(this.#checkpointPath(runId), record);
    return record;
  }

  async loadCheckpoint<T>(runId: string): Promise<CheckpointRecord<T> | undefined> {
    const record = await readJson<CheckpointRecord<T>>(this.#checkpointPath(runId));
    if (record !== undefined) {
      this.#assertCheckpoint(record, runId);
    }
    return record;
  }

  async loadLatestCheckpoint<T>(): Promise<CheckpointRecord<T> | undefined> {
    const records = await this.#readDirectory<CheckpointRecord<T>>(this.#checkpointsDirectory);
    for (const record of records) {
      this.#assertCheckpoint(record);
    }
    return records.sort((left, right) =>
      right.savedAt.localeCompare(left.savedAt) || right.runId.localeCompare(left.runId),
    )[0];
  }

  async deleteCheckpoint(runId: string): Promise<void> {
    await rm(this.#checkpointPath(runId), { force: true });
  }

  async finishJob<T>(jobId: string, result: T): Promise<FinishedJobRecord<T>> {
    const record: FinishedJobRecord<T> = {
      version: 1,
      jobId,
      finishedAt: this.#now().toISOString(),
      result,
    };
    await atomicWriteJson(this.#finishedJobPath(jobId), record);
    return record;
  }

  async loadFinishedJob<T>(jobId: string): Promise<FinishedJobRecord<T> | undefined> {
    const record = await readJson<FinishedJobRecord<T>>(this.#finishedJobPath(jobId));
    if (record !== undefined) {
      this.#assertFinishedJob(record, jobId);
    }
    return record;
  }

  async isJobFinished(jobId: string): Promise<boolean> {
    return (await this.loadFinishedJob(jobId)) !== undefined;
  }

  async listFinishedJobs<T>(): Promise<FinishedJobRecord<T>[]> {
    const records = await this.#readDirectory<FinishedJobRecord<T>>(this.#finishedJobsDirectory);
    for (const record of records) {
      this.#assertFinishedJob(record);
    }
    return records.sort((left, right) => left.finishedAt.localeCompare(right.finishedAt));
  }

  get #checkpointsDirectory(): string {
    return join(this.#rootDirectory, 'checkpoints');
  }

  get #finishedJobsDirectory(): string {
    return join(this.#rootDirectory, 'finished-jobs');
  }

  #checkpointPath(runId: string): string {
    return identifierFile(this.#checkpointsDirectory, runId);
  }

  #finishedJobPath(jobId: string): string {
    return identifierFile(this.#finishedJobsDirectory, jobId);
  }

  async #readDirectory<T>(directory: string): Promise<T[]> {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw error;
    }

    const records: T[] = [];
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.json')) {
        const record = await readJson<T>(join(directory, entry.name));
        if (record !== undefined) {
          records.push(record);
        }
      }
    }
    return records;
  }

  #assertCheckpoint(record: CheckpointRecord, expectedRunId?: string): void {
    if (
      record.version !== 1 ||
      typeof record.runId !== 'string' ||
      typeof record.savedAt !== 'string' ||
      !('checkpoint' in record) ||
      (expectedRunId !== undefined && record.runId !== expectedRunId)
    ) {
      throw new Error('Stored checkpoint has an invalid or mismatched envelope.');
    }
  }

  #assertFinishedJob(record: FinishedJobRecord, expectedJobId?: string): void {
    if (
      record.version !== 1 ||
      typeof record.jobId !== 'string' ||
      typeof record.finishedAt !== 'string' ||
      !('result' in record) ||
      (expectedJobId !== undefined && record.jobId !== expectedJobId)
    ) {
      throw new Error('Stored finished-job record has an invalid or mismatched envelope.');
    }
  }
}
