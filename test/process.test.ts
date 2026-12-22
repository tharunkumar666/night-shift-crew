import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCommand, startCommand } from '../src/process.js';
import { buildChildEnv } from '../src/child-env.js';

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'night process '));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('process command deadlines', () => {
  it('stops the whole process tree when the deadline expires', async () => {
    const childPidFile = join(directory, 'child.pid');
    const parentProgram = join(directory, 'parent.cjs');
    await writeFile(parentProgram, String.raw`
      const fs = require('node:fs');
      const { spawn } = require('node:child_process');
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        shell: false,
        stdio: 'ignore',
      });
      fs.writeFileSync(process.argv[2], String(child.pid));
      setInterval(() => {}, 1000);
    `);

    const started = startCommand(
      { executable: process.execPath, prefixArgs: [parentProgram, childPidFile] },
      [],
      {
        env: buildChildEnv('test'),
        timeoutMs: 1000,
        ...(process.platform === 'win32' ? {
          killTree: (parent) => {
            try {
              process.kill(Number(readFileSync(childPidFile, 'utf8')));
            } catch {
              // The child may already have exited with its parent.
            }
            parent.kill('SIGKILL');
          },
        } : {}),
      },
    );
    const result = await started.completion;

    expect(result.timedOut).toBe(true);
    expect(result.timeoutMs).toBe(1000);
    const childPid = Number(await readFile(childPidFile, 'utf8'));
    expect(alive(started.child.pid!)).toBe(false);
    const deadline = Date.now() + 2000;
    while (alive(childPid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(alive(childPid)).toBe(false);
  });

  it('reports normal completion without a timeout', async () => {
    const result = await runCommand(
      { executable: process.execPath },
      ['-e', 'process.exit(0)'],
      { env: buildChildEnv('test'), timeoutMs: 1000 },
    );
    expect(result).toMatchObject({ exitCode: 0, timedOut: false, timeoutMs: 1000 });
  });

  it('rejects an invalid deadline before spawning', () => {
    expect(() => startCommand(
      { executable: process.execPath },
      ['-e', 'process.exit(0)'],
      { env: buildChildEnv('test'), timeoutMs: 0 },
    )).toThrow(/positive finite/);
  });
});
