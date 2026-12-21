import { describe, expect, it } from 'vitest';
import { allowedVariablesFor, buildChildEnv } from '../src/child-env.js';

const secrets = {
  AWS_BEARER_TOKEN_BEDROCK: 'bedrock-test-secret',
  NVIDIA_API_KEY: 'nvidia-test-secret',
  SONAR_TOKEN: 'sonar-test-secret',
  GITHUB_TOKEN: 'github-test-secret',
  GH_TOKEN: 'gh-test-secret',
  OMEGA_API_KEY: 'omega-test-secret',
  AWS_SECRET_ACCESS_KEY: 'unapproved-test-secret',
};

describe('buildChildEnv', () => {
  it('keeps only base variables for target tests', () => {
    const source = { ...secrets, Path: 'test-path', CI: 'true', RANDOM_VALUE: 'no', EMPTY: undefined };
    expect(buildChildEnv('test', source)).toEqual({ Path: 'test-path', CI: 'true' });
    expect(source.Path).toBe('test-path');
  });

  it('gives Tirion model credentials but no SonarQube, GitHub, or Omega credentials', () => {
    const result = buildChildEnv('tirion', { ...secrets, AWS_REGION: 'region', CREW_MODEL: 'model' });
    expect(result).toEqual({
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-test-secret',
      NVIDIA_API_KEY: 'nvidia-test-secret',
      AWS_REGION: 'region',
      CREW_MODEL: 'model',
    });
  });

  it('scopes service credentials to their own programs', () => {
    expect(buildChildEnv('sonar', secrets)).toEqual({ SONAR_TOKEN: 'sonar-test-secret' });
    expect(buildChildEnv('github', { ...secrets, TARGET_FORK: 'owner/repo' })).toEqual({
      GITHUB_TOKEN: 'github-test-secret',
      GH_TOKEN: 'gh-test-secret',
      TARGET_FORK: 'owner/repo',
    });
    expect(buildChildEnv('omega', secrets)).toEqual({
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-test-secret',
      NVIDIA_API_KEY: 'nvidia-test-secret',
      OMEGA_API_KEY: 'omega-test-secret',
    });
  });

  it('matches allowed names case-insensitively without inheriting similarly named secrets', () => {
    const result = buildChildEnv('sonar', { sonar_token: 'test-secret', SONAR_TOKEN_EXTRA: 'excluded' });
    expect(result).toEqual({ sonar_token: 'test-secret' });
  });

  it('returns a fresh allowlist that callers cannot use to alter later results', () => {
    const allowed = allowedVariablesFor('test') as string[];
    allowed.push('SONAR_TOKEN');
    expect(buildChildEnv('test', { SONAR_TOKEN: 'excluded' })).toEqual({});
  });
});
