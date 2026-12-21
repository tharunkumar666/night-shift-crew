import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

describe('SonarQube Cloud US region CI configuration', () => {
  it('selects the US region without setting a Cloud server host URL', async () => {
    const workflow = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');

    expect(workflow).toContain('SONAR_REGION: us');
    expect(workflow).not.toContain('SONAR_HOST_URL:');
  });
});
