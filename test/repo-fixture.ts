import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildChildEnv } from '../src/child-env.js';
import { combinedOutput, runCommand } from '../src/process.js';
import type { RepoOptions } from '../src/repo.js';

export interface RepoFixture {
  readonly directory: string;
  readonly sourceRepo: string;
  readonly bareRepo: string;
  readonly options: RepoOptions;
  readonly ghLog: string;
  readonly npmLog: string;
}

export async function git(cwd: string, args: readonly string[]): Promise<string> {
  const result = await runCommand({ executable: 'git' }, ['-C', cwd, ...args], {
    env: buildChildEnv('test'),
    timeoutMs: 120_000,
  });
  if (result.exitCode !== 0) throw new Error(combinedOutput(result));
  return result.stdout;
}

export async function createRepoFixture(): Promise<RepoFixture> {
  const directory = await mkdtemp(join(tmpdir(), 'night repo '));
  const sourceRepo = join(directory, 'source repo');
  const bareRepo = join(directory, 'fork remote.git');
  const worktreeRoot = join(directory, 'work trees');
  const ghLog = join(directory, 'gh calls.log');
  const npmLog = join(directory, 'npm calls.log');
  await mkdir(sourceRepo);
  await git(directory, ['init', '-b', 'master', sourceRepo]);
  await git(sourceRepo, ['config', 'user.name', 'Test User']);
  await git(sourceRepo, ['config', 'user.email', 'test@example.invalid']);
  await writeFile(join(sourceRepo, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', private: true }));
  await writeFile(join(sourceRepo, 'package-lock.json'), JSON.stringify({
    name: 'fixture', version: '1.0.0', lockfileVersion: 3, requires: true,
    packages: { '': { name: 'fixture', version: '1.0.0' } },
  }));
  await writeFile(join(sourceRepo, '.gitignore'), 'node_modules/\n');
  await writeFile(join(sourceRepo, 'sample.js'), 'module.exports = 1;\n');
  await git(sourceRepo, ['add', '-A']);
  await git(sourceRepo, ['commit', '-m', 'Initial fixture']);
  await git(directory, ['init', '--bare', '-b', 'master', bareRepo]);

  const gitProgram = join(directory, 'fake git.cjs');
  const pushLog = join(directory, 'push calls.log');
  await writeFile(gitProgram, String.raw`
    const fs = require('node:fs');
    const path = require('node:path');
    const { spawnSync } = require('node:child_process');
    const [logPath, bareRepo, ...args] = process.argv.slice(2);
    if (process.env.GIT_TERMINAL_PROMPT !== '0' || process.env.GCM_INTERACTIVE !== 'never' || process.env.GH_PROMPT_DISABLED !== '1') process.exit(3);
    const transportIndex = args.findIndex((arg) => arg === 'push' || arg === 'ls-remote');
    const operation = transportIndex === -1 ? undefined : args[transportIndex];
    if (operation === undefined) {
      const result = spawnSync('git', args, { shell: false, stdio: 'inherit', env: process.env });
      process.exitCode = result.status === null ? 1 : result.status;
    } else if (operation === 'ls-remote') {
      const ref = args[transportIndex + 2];
      const current = spawnSync('git', ['-C', bareRepo, 'rev-parse', '--verify', ref], { shell: false, encoding: 'utf8' });
      if (current.status === 0) process.stdout.write(current.stdout.trim() + '\t' + ref + '\n');
    } else {
      const pushArgs = args.slice(transportIndex + 1);
      const lease = pushArgs.find((arg) => arg.startsWith('--force-with-lease='));
      const remote = pushArgs.find((arg) => !arg.startsWith('--'));
      const refspec = pushArgs[pushArgs.indexOf(remote) + 1];
      if (remote !== 'https://github.com/owner/fork.git') { console.error('bad remote', remote); process.exit(2); }
      const cwd = args[args.indexOf('-C') + 1];
      const branch = refspec.split(':')[0];
      const remoteRef = 'refs/heads/' + branch;
      const oldResult = spawnSync('git', ['-C', bareRepo, 'rev-parse', '--verify', remoteRef], { shell: false, encoding: 'utf8' });
      const oldSha = oldResult.status === 0 ? oldResult.stdout.trim() : '';
      const sha = spawnSync('git', ['-C', cwd, 'rev-parse', branch], { shell: false, encoding: 'utf8' });
      if (sha.status !== 0) { console.error(String(sha.stderr || sha.error)); process.exit(sha.status || 1); }
      const newSha = sha.stdout.trim();
      const common = spawnSync('git', ['-C', cwd, 'rev-parse', '--git-common-dir'], { shell: false, encoding: 'utf8' });
      if (common.status !== 0) { console.error(String(common.stderr || common.error)); process.exit(common.status || 1); }
      const commonDir = path.resolve(cwd, common.stdout.trim());
      fs.cpSync(path.join(commonDir, 'objects'), path.join(bareRepo, 'objects'), { recursive: true, force: false });
      if (lease) {
        const expected = lease.slice('--force-with-lease='.length).split(':').pop();
        if (expected !== oldSha) { console.error('stale info'); process.exit(1); }
      } else if (oldSha) {
        const ancestry = spawnSync('git', ['-C', bareRepo, 'merge-base', '--is-ancestor', oldSha, newSha], { shell: false });
        if (ancestry.status !== 0) { console.error('non-fast-forward'); process.exit(1); }
      }
      const update = spawnSync('git', ['-C', bareRepo, 'update-ref', remoteRef, newSha], { shell: false });
      if (update.status !== 0) { console.error(String(update.stderr || update.error)); process.exit(update.status || 1); }
      fs.appendFileSync(logPath, JSON.stringify({ cwd, remote, refspec, lease }) + '\n');
    }
  `);

  const ghProgram = join(directory, 'fake gh.cjs');
  const ghState = join(directory, 'gh state.json');
  await writeFile(ghProgram, String.raw`
    const fs = require('node:fs');
    const [logPath, statePath, ...args] = process.argv.slice(2);
    if (process.env.GIT_TERMINAL_PROMPT !== '0' || process.env.GCM_INTERACTIVE !== 'never' || process.env.GH_PROMPT_DISABLED !== '1') process.exit(3);
    fs.appendFileSync(logPath, JSON.stringify(args) + '\n');
    const flag = (name) => args[args.indexOf(name) + 1];
    if (args[0] === 'pr' && args[1] === 'list') {
      if (!flag('--repo') || !flag('--base')) process.exit(2);
      const head = flag('--head') || '';
      const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : [];
      const fields = flag('--json') || '';
      const withOwners = fields.includes('headRepositoryOwner');
      const candidates = state.flatMap((pr) => [
        { ...pr, number: 99, url: 'https://example.test/pr/99', headRepositoryOwner: withOwners ? { login: 'other-owner' } : undefined },
        { ...pr, headRepositoryOwner: withOwners ? { login: 'owner' } : undefined },
      ]);
      process.stdout.write(JSON.stringify(head.includes(':') ? [] : candidates));
    } else if (args[0] === 'pr' && args[1] === 'create') {
      if (!flag('--repo') || !flag('--base') || !args.includes('--draft') || flag('--head') !== 'owner:night/javascript-S3923') process.exit(2);
      const pr = { number: 1, url: 'https://example.test/pr/1', isDraft: true };
      fs.writeFileSync(statePath, JSON.stringify([pr]));
      process.stdout.write(pr.url + '\n');
    } else if (args[0] === 'pr' && args[1] === 'ready') {
      // The real command accepts only a number and --repo.
      if (args.length !== 5 || args[2] !== '1' || args[3] !== '--repo' || args[4] !== 'owner/fork') {
        console.error('unknown flag'); process.exit(1);
      }
    } else if (args[0] === 'auth' && args[1] === 'setup-git') {
      process.exitCode = 0;
    } else {
      process.exitCode = 2;
    }
  `);
  const npmProgram = join(directory, 'fake npm.cjs');
  await writeFile(npmProgram, String.raw`
    const fs = require('node:fs');
    const [logPath, ...args] = process.argv.slice(2);
    fs.appendFileSync(logPath, JSON.stringify({ cwd: process.cwd(), args }) + '\n');
  `);

  return {
    directory,
    sourceRepo,
    bareRepo,
    ghLog,
    npmLog,
    options: {
      sourceRepo,
      worktreeRoot,
      issueKey: 'javascript-S3923',
      configuredFork: 'owner/fork',
      baseBranch: 'master',
      environment: { PATH: process.env['PATH'], HOME: directory, USERPROFILE: directory },
      gh: { executable: process.execPath, prefixArgs: [ghProgram, ghLog, ghState] },
      git: { executable: process.execPath, prefixArgs: [gitProgram, pushLog, bareRepo] },
      npm: { executable: process.execPath, prefixArgs: [npmProgram, npmLog] },
    },
  };
}

export async function jsonLines(path: string): Promise<unknown[]> {
  try {
    return (await readFile(path, 'utf8')).trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}
