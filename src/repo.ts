import { existsSync } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { buildChildEnv } from './child-env.js';
import type { Environment } from './config.js';
import { combinedOutput, runCommand, type CommandResult, type CommandSpec } from './process.js';

export interface RepoOptions {
  readonly sourceRepo: string;
  readonly worktreeRoot: string;
  readonly issueKey: string;
  readonly configuredFork: string;
  readonly pullRequestText?: { readonly title: string; readonly body: string };
  readonly repository?: string;
  readonly baseBranch?: string;
  readonly githubToken?: string;
  readonly environment?: Environment;
  readonly git?: CommandSpec;
  readonly npm?: CommandSpec;
  readonly gh?: CommandSpec;
}

export interface PreparedWorktree {
  readonly worktree: string;
  readonly branch: string;
  readonly baseBranch: string;
}

export interface CommitResult {
  readonly commitSha: string;
  readonly createdCommit: boolean;
  readonly changedFiles: readonly string[];
}

export interface PullRequest {
  readonly number: number;
  readonly url: string;
  readonly isDraft: boolean;
}

export interface PublishResult extends CommitResult {
  readonly pullRequest: PullRequest;
}

const GIT_SETTINGS = ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf'];
const DEFAULT_GIT: CommandSpec = { executable: 'git' };
const DEFAULT_GH: CommandSpec = { executable: 'gh' };

export function defaultNpmProgram(): CommandSpec {
  const executableDirectory = dirname(process.execPath);
  const candidates = [
    process.env['npm_execpath'],
    join(executableDirectory, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(executableDirectory, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  const npmCli = candidates.find((candidate) => candidate !== undefined && existsSync(candidate));
  return npmCli === undefined
    ? { executable: 'npm' }
    : { executable: process.execPath, prefixArgs: [npmCli] };
}


function paths(options: RepoOptions): PreparedWorktree {
  if (!/^[A-Za-z0-9._-]+$/.test(options.issueKey) || options.issueKey === '.' || options.issueKey === '..') {
    throw new Error('issueKey must contain only letters, numbers, dots, underscores, or dashes.');
  }
  const branch = `night/${options.issueKey}`;
  return {
    worktree: join(options.worktreeRoot, `night-${options.issueKey}`),
    branch,
    baseBranch: options.baseBranch ?? 'master',
  };
}

function pullRequestText(options: RepoOptions): { readonly title: string; readonly body: string } {
  return options.pullRequestText ?? {
    title: `Fix SonarQube issue ${options.issueKey}`,
    body: `Automated draft for ${options.issueKey}.`,
  };
}

function configuredFork(options: RepoOptions): string {
  if (options.repository !== undefined && options.repository !== options.configuredFork) {
    throw new Error(`Refusing repository ${options.repository}; configured fork is ${options.configuredFork}.`);
  }
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(options.configuredFork)) {
    throw new Error('configuredFork must be an owner/repository name, not a URL.');
  }
  return options.configuredFork;
}

function checked(result: CommandResult, operation: string): CommandResult {
  if (result.timedOut) throw new Error(`${operation} timed out after ${result.timeoutMs} ms.`);
  if (result.exitCode !== 0) {
    const detail = combinedOutput(result).trim() || result.error?.message || 'unknown error';
    throw new Error(`${operation} failed: ${detail}`);
  }
  return result;
}

function git(options: RepoOptions, cwd: string, args: readonly string[]): Promise<CommandResult> {
  return runCommand(options.git ?? DEFAULT_GIT, [...GIT_SETTINGS, '-C', cwd, ...args], {
    env: nonInteractiveEnvironment(buildChildEnv('test', options.environment)),
    timeoutMs: 120_000,
  });
}

async function gitChecked(options: RepoOptions, cwd: string, args: readonly string[]): Promise<CommandResult> {
  return checked(await git(options, cwd, args), 'git');
}

function nonInteractiveEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...source,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GH_PROMPT_DISABLED: '1',
  };
}

function githubEnvironment(options: RepoOptions): NodeJS.ProcessEnv {
  const env = buildChildEnv('github', options.environment);
  if (options.githubToken !== undefined && options.githubToken !== '') {
    env['GH_TOKEN'] = options.githubToken;
    env['GITHUB_TOKEN'] = options.githubToken;
  }
  return nonInteractiveEnvironment(env);
}

function gh(options: RepoOptions, args: readonly string[]): Promise<CommandResult> {
  return runCommand(options.gh ?? DEFAULT_GH, args, { env: githubEnvironment(options), timeoutMs: 120_000 });
}

async function ghChecked(options: RepoOptions, args: readonly string[]): Promise<CommandResult> {
  return checked(await gh(options, args), 'gh');
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export async function prepareWorktree(options: RepoOptions): Promise<PreparedWorktree> {
  configuredFork(options);
  const prepared = paths(options);
  const { worktree, branch, baseBranch } = prepared;
  await mkdir(options.worktreeRoot, { recursive: true });

  if (await exists(join(worktree, '.git'))) {
    const currentBranch = (await gitChecked(options, worktree, ['branch', '--show-current'])).stdout.trim();
    if (currentBranch !== branch) throw new Error(`Worktree is on ${currentBranch}, not ${branch}.`);
  } else {
    await rm(worktree, { recursive: true, force: true });
    const branchCheck = await git(options, options.sourceRepo, [
      'show-ref', '--verify', '--quiet', `refs/heads/${branch}`,
    ]);
    if (branchCheck.exitCode !== 0 && branchCheck.exitCode !== 1) checked(branchCheck, 'git branch lookup');
    const args = branchCheck.exitCode === 0
      ? ['worktree', 'add', worktree, branch]
      : ['worktree', 'add', '-b', branch, worktree, baseBranch];
    await gitChecked(options, options.sourceRepo, args);
  }

  await gitChecked(options, worktree, ['reset', '--hard', baseBranch]);
  await gitChecked(options, worktree, ['clean', '-ffdx']);
  checked(await runCommand(options.npm ?? defaultNpmProgram(), ['ci', '--ignore-scripts'], {
    cwd: worktree,
    env: buildChildEnv('test', options.environment),
    timeoutMs: 600_000,
  }), 'npm ci');
  return prepared;
}

export async function changedFiles(options: RepoOptions): Promise<readonly string[]> {
  const { worktree, baseBranch } = paths(options);
  const result = await gitChecked(options, worktree, [
    'diff', '--name-only', '-z', `${baseBranch}...HEAD`,
  ]);
  return result.stdout.split('\0').filter((path) => path !== '');
}

export async function commitChanges(options: RepoOptions): Promise<CommitResult> {
  const { worktree, branch } = paths(options);
  const currentBranch = (await gitChecked(options, worktree, ['branch', '--show-current'])).stdout.trim();
  if (currentBranch !== branch) throw new Error(`Worktree is on ${currentBranch}, not ${branch}.`);

  await gitChecked(options, worktree, ['add', '-A']);
  const staged = await git(options, worktree, ['diff', '--cached', '--quiet']);
  if (staged.exitCode !== 0 && staged.exitCode !== 1) checked(staged, 'git staged diff');
  const createdCommit = staged.exitCode === 1;
  if (createdCommit) {
    await gitChecked(options, worktree, ['commit', '-m', pullRequestText(options).title]);
  }
  const commitSha = (await gitChecked(options, worktree, ['rev-parse', 'HEAD'])).stdout.trim();
  return { commitSha, createdCommit, changedFiles: await changedFiles(options) };
}

export async function pushBranch(options: RepoOptions): Promise<void> {
  const fork = configuredFork(options);
  const { branch, worktree } = paths(options);
  if (options.githubToken !== undefined && options.githubToken !== '') {
    await ghChecked(options, ['auth', 'setup-git']);
  }
  if (!branch.startsWith('night/')) throw new Error(`Refusing to force-push non-night branch ${branch}.`);
  const remoteUrl = `https://github.com/${fork}.git`;
  const remoteRef = `refs/heads/${branch}`;
  const remote = await gitChecked(options, worktree, ['ls-remote', remoteUrl, remoteRef]);
  const remoteLine = remote.stdout.trim();
  const remoteSha = remoteLine === '' ? undefined : remoteLine.split(/\s+/)[0];
  if (remoteSha !== undefined && !/^[0-9a-f]{40,64}$/i.test(remoteSha)) {
    throw new Error('git ls-remote returned an invalid branch SHA.');
  }
  await gitChecked(options, worktree, [
    'push',
    ...(remoteSha === undefined ? [] : [`--force-with-lease=${branch}:${remoteSha}`]),
    remoteUrl,
    `${branch}:${branch}`,
  ]);
}

async function existingPullRequest(options: RepoOptions): Promise<PullRequest | undefined> {
  const fork = configuredFork(options);
  const { branch, baseBranch } = paths(options);
  const owner = fork.split('/')[0]!;
  const result = await ghChecked(options, [
    'pr', 'list', '--repo', fork, '--base', baseBranch, '--head', branch,
    '--state', 'open', '--json', 'number,url,isDraft,headRepositoryOwner', '--limit', '1',
  ]);
  const parsed: unknown = JSON.parse(result.stdout);
  if (!Array.isArray(parsed)) throw new Error('gh returned an invalid pull request list.');
  const value = parsed.find((entry) => {
    const candidate = entry as Partial<PullRequest> & { headRepositoryOwner?: { login?: unknown } };
    return candidate.headRepositoryOwner?.login === owner;
  }) as (Partial<PullRequest> & { headRepositoryOwner?: { login?: unknown } }) | undefined;
  if (value === undefined) return undefined;
  if (typeof value.number !== 'number' || typeof value.url !== 'string') {
    throw new Error('gh returned an invalid pull request record.');
  }
  return { number: value.number, url: value.url, isDraft: value.isDraft === true };
}

export async function markPullRequestReady(options: RepoOptions, pullRequestNumber: number): Promise<void> {
  const fork = configuredFork(options);
  await ghChecked(options, ['pr', 'ready', String(pullRequestNumber), '--repo', fork]);
}

export async function openDraftPullRequest(options: RepoOptions): Promise<PullRequest> {
  const existing = await existingPullRequest(options);
  if (existing !== undefined) return existing;

  const fork = configuredFork(options);
  const { branch, baseBranch } = paths(options);
  const owner = fork.split('/')[0]!;
  await ghChecked(options, [
    'pr', 'create', '--repo', fork, '--base', baseBranch, '--head', `${owner}:${branch}`,
    '--draft', '--title', pullRequestText(options).title,
    '--body', pullRequestText(options).body,
  ]);
  const created = await existingPullRequest(options);
  if (created === undefined) throw new Error('Draft pull request was not visible after creation.');
  return created;
}

export async function publish(options: RepoOptions): Promise<PublishResult> {
  configuredFork(options);
  const commit = await commitChanges(options);
  await pushBranch(options);
  const pullRequest = await openDraftPullRequest(options);
  return { ...commit, pullRequest };
}
