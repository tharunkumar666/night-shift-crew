import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { buildChildEnv } from '../src/child-env.js';
import { runCommand } from '../src/process.js';
import { defaultNpmProgram } from '../src/repo.js';

describe('project process and CI configuration', () => {
  it('uses scan Action v9, the US region, and LF line endings', async () => {
    const workflow = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const attributes = await readFile(new URL('../.gitattributes', import.meta.url), 'utf8');

    expect(workflow).toMatch(/SonarSource\/sonarqube-scan-action@[0-9a-f]{40} # v9/);
    expect(workflow).toContain('SONAR_REGION: us');
    expect(attributes).toBe('* text=auto eol=lf\n');
  });

  it('can run the default npm program without a shell', async () => {
    const result = await runCommand(defaultNpmProgram(), ['--version'], {
      env: buildChildEnv('test'),
      timeoutMs: 120_000,
    });

    expect(result.error).toBeUndefined();
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });
});
