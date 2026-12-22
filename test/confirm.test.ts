import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { confirmRuleChange } from '../src/confirm.js';

let directory: string;
let beforeFile: string;
let afterFile: string;

const flagged = `export function choose(value: boolean): number {
  // eslint-disable-next-line sonarjs/no-all-duplicated-branches
  if (value) {
    return 1;
  } else {
    return 1;
  }
}
`;
const fixed = `export function choose(value: boolean): number {
  if (value) {
    return 1;
  } else {
    return 2;
  }
}
`;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'night confirm files '));
  beforeFile = join(directory, 'before file.ts');
  afterFile = join(directory, 'after file.ts');
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

async function files(before: string, after: string): Promise<void> {
  await writeFile(beforeFile, before);
  await writeFile(afterFile, after);
}

function options() {
  return { rule: 'javascript:S3923', beforeFile, afterFile, issueLine: 3 };
}

describe('confirmRuleChange', () => {
  it('confirms a fix twice and ignores inline disable comments in paths with spaces', async () => {
    await files(flagged, fixed);

    const first = await confirmRuleChange(options());
    const second = await confirmRuleChange(options());

    expect(first.status).toBe('confirmed');
    expect(first.reason).toBeUndefined();
    expect(first.eslintRule).toBe('sonarjs/no-all-duplicated-branches');
    expect(first.beforeFindings.some((finding) => finding.ruleId === first.eslintRule)).toBe(true);
    expect(first.afterFindings).toEqual([]);
    expect(first.newFindings).toEqual([]);
    expect(second).toEqual(first);
  }, 90_000);

  it.each([
    ['javascript:S7773', 'export const n = parseInt("1", 10);\n', 'export const n = Number.parseInt("1", 10);\n'],
    ['javascript:S7767', 'export const n = 1.5 >> 0;\n', 'export const n = Math.trunc(1.5);\n'],
  ])('confirms %s, which SonarQube takes from the unicorn rule pack', async (rule, before, after) => {
    await files(before, after);
    expect((await confirmRuleChange({ ...options(), rule, issueLine: 1 })).status).toBe('confirmed');
    await files(before, before);
    expect((await confirmRuleChange({ ...options(), rule, issueLine: 1 })).reason).toBe('after-still-flagged');
  }, 90_000);

  it('works when the target project has its own eslint.config.js', async () => {
    await files(flagged, fixed);
    await writeFile(join(directory, 'eslint.config.js'), 'throw new Error("the target config must not be loaded");\n');
    expect((await confirmRuleChange(options())).status).toBe('confirmed');
  }, 90_000);

  it('confirms only the reported finding when another occurrence shifts but remains', async () => {
    const twoIssues = `export function choose(value: boolean, other: boolean): number {
  // eslint-disable-next-line sonarjs/no-all-duplicated-branches
  if (value) {
    return 1;
  } else {
    return 1;
  }
  if (other) {
    return 1;
  } else {
    return 1;
  }
}
`;
    const after = `// inserted line one\n// inserted line two\n${twoIssues
      .replace('return 1;\n  } else {\n    return 1;', 'return 1;\n  } else {\n    return 2;')}`;
    await files(twoIssues, after);

    const result = await confirmRuleChange(options());

    expect(result.status).toBe('confirmed');
    expect(result.afterFindings.filter((finding) => finding.ruleId === result.eslintRule)).toHaveLength(1);
    expect(result.newFindings).toEqual([]);
  }, 90_000);

  it('does not mistake an unchanged issue at a shifted line for a fix', async () => {
    await files(flagged, `// inserted line one\n// inserted line two\n${flagged}`);
    const result = await confirmRuleChange(options());
    expect(result).toMatchObject({ status: 'not-confirmed', reason: 'after-still-flagged' });
  }, 90_000);

  it('rejects a rule that still flags the changed file', async () => {
    await files(flagged, flagged);
    const result = await confirmRuleChange(options());
    expect(result).toMatchObject({ status: 'not-confirmed', reason: 'after-still-flagged' });
  }, 90_000);

  it('rejects a change when the original issue cannot be reproduced', async () => {
    await files(fixed, fixed);
    const result = await confirmRuleChange(options());
    expect(result).toMatchObject({ status: 'not-confirmed', reason: 'before-not-flagged' });
  }, 90_000);

  it('rejects new findings even when the target issue is gone', async () => {
    await files(flagged, `${fixed}\nexport const broken = ;\n`);
    const result = await confirmRuleChange(options());
    expect(result).toMatchObject({ status: 'not-confirmed', reason: 'new-findings' });
    expect(result.newFindings.length).toBeGreaterThan(0);
  }, 90_000);

  it('uses supplied base contents instead of reading the working-folder before file', async () => {
    await writeFile(beforeFile, 'this file must not be read: export const broken = ;\n');
    await writeFile(afterFile, fixed);

    const result = await confirmRuleChange({ ...options(), beforeContents: flagged });

    expect(result.status).toBe('confirmed');
  }, 90_000);

  it.each(['javascript:S999999', 'python:S3923'])('returns cannot check for unsupported rule %s', async (rule) => {
    await files(flagged, fixed);
    const result = await confirmRuleChange({ ...options(), rule });
    expect(result).toMatchObject({
      status: 'cannot check', reason: 'unsupported-rule', eslintRule: undefined,
      beforeFindings: [], afterFindings: [], newFindings: [],
    });
  });
});
