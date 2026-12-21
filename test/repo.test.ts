import { access, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDraftPullRequest, prepareWorktree, publish } from '../src/repo.js';
import { createRepoFixture, git, jsonLines, type RepoFixture } from './repo-fixture.js';

let fixture: RepoFixture;
beforeEach(async () => {
  fixture = await createRepoFixture();
});
afterEach(async () => {
  if (fixture !== undefined) {
    await rm(fixture.directory, { recursive: true, force: true });
  }
});

describe('repository worktrees and publishing', () => {
  it('creates a clean worktree and resets it safely on a second prepare', async () => {
    const first = await prepareWorktree(fixture.options);
    expect(first).toEqual({
      worktree: join(fixture.directory, 'work trees', 'night-javascript-S3923'),
      branch: 'night/javascript-S3923',
      baseBranch: 'master',
    });
    expect((await git(first.worktree, ['branch', '--show-current'])).trim()).toBe(first.branch);

    await writeFile(join(first.worktree, 'sample.js'), 'uncommitted = true;\n');
    await writeFile(join(first.worktree, 'untracked.js'), 'remove me\n');
    const second = await prepareWorktree(fixture.options);

    expect(await readFile(join(second.worktree, 'sample.js'), 'utf8')).toBe('module.exports = 1;\n');
    await expect(access(join(second.worktree, 'untracked.js'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await jsonLines(fixture.npmLog)).toEqual([
      { cwd: first.worktree, args: ['ci', '--ignore-scripts'] },
      { cwd: first.worktree, args: ['ci', '--ignore-scripts'] },
    ]);
  });

  it('commits, pushes locally, reuses a draft PR, and preserves line endings on repeat', async () => {
    const { worktree, branch } = await prepareWorktree(fixture.options);
    const crlf = 'first\r\nsecond\r\n';
    await writeFile(join(worktree, 'crlf file.js'), crlf);

    const first = await publish(fixture.options);
    const second = await publish(fixture.options);

    expect(first.createdCommit).toBe(true);
    expect(second.createdCommit).toBe(false);
    expect(second.commitSha).toBe(first.commitSha);
    expect(first.changedFiles).toEqual(['crlf file.js']);
    expect(second.changedFiles).toEqual(first.changedFiles);
    expect(first.pullRequest).toEqual({ number: 1, url: 'https://example.test/pr/1', isDraft: true });
    expect(second.pullRequest).toEqual(first.pullRequest);
    expect((await git(fixture.bareRepo, ['rev-parse', `refs/heads/${branch}`])).trim()).toBe(first.commitSha);
    expect(await git(worktree, ['show', 'HEAD:crlf file.js'])).toBe(crlf);

    const ghCalls = await jsonLines(fixture.ghLog) as string[][];
    expect(ghCalls.filter((args) => args[1] === 'create')).toHaveLength(1);
    expect(ghCalls.filter((args) => args[0] === 'auth')).toHaveLength(0);
    for (const args of ghCalls) {
      expect(args).toContain('--repo');
      expect(args[args.indexOf('--repo') + 1]).toBe('owner/fork');
      if (args[0] === 'pr') {
        expect(args).toContain('--base');
        expect(args[args.indexOf('--base') + 1]).toBe('master');
      }
    }
  }, 20_000);

  it('refuses any repository other than the configured fork before running commands', async () => {
    await expect(publish({ ...fixture.options, repository: 'upstream/not-the-fork' }))
      .rejects.toThrow(/Refusing repository/);
    expect(await jsonLines(fixture.ghLog)).toEqual([]);
  });

  it('reuses an existing draft PR instead of creating another', async () => {
    const first = await openDraftPullRequest(fixture.options);
    const second = await openDraftPullRequest(fixture.options);
    expect(second).toEqual(first);
    const calls = await jsonLines(fixture.ghLog) as string[][];
    expect(calls.filter((args) => args[1] === 'create')).toHaveLength(1);
    expect(calls.filter((args) => args[1] === 'list')).toHaveLength(3);
  });
});
