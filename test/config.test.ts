import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { configuredSecrets, loadConfig } from '../src/config.js';

describe('loadConfig', () => {
  it('uses documented defaults without requiring credentials', () => {
    const config = loadConfig({});

    expect(config.models).toEqual({
      crew: 'moonshotai.kimi-k2.5',
      finalReview: 'global.moonshotai.kimi-k3.1',
      tirion: 'qwen.qwen3-coder-next',
      tirionStrong: 'global.moonshotai.kimi-k3.1',
    });
    expect(config.aws.region).toBe('ap-southeast-2');
    expect(config.sonar.hostUrl).toBe('https://sonarqube.us');
    expect(config.runsDirectory).toBe(resolve('runs'));
    expect(config.target).toEqual({ sourceRepo: undefined, worktreeRoot: resolve('.state/worktrees'), baseBranch: 'master' });
    expect(config.run).toEqual({
      durationMs: 23_400_000,
      issueRefreshMs: 1_200_000,
      stateDirectory: resolve('.state'),
      tirionTimeoutSeconds: 600,
      providerProfile: 'bedrock',
    });
    expect(config.limits).toEqual({
      maxTirionRuns: 150,
      maxTirionCostUsd: 25,
      gateTimeoutMs: 900_000,
      gatePollIntervalMs: 10_000,
    });
    expect(configuredSecrets(config)).toEqual([]);
  });

  it('reads supported settings and preserves secrets only as config values', () => {
    const config = loadConfig({
      CREW_MODEL: 'crew-model',
      FINAL_MODEL: 'final-model',
      TIRION_MODEL: 'tirion-model',
      TIRION_STRONG_MODEL: 'strong-model',
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-test-secret',
      AWS_REGION: 'test-region-1',
      NVIDIA_API_KEY: 'nvidia-test-secret',
      SONAR_HOST_URL: 'https://sonar.example.test/sonar///',
      SONAR_TOKEN: 'sonar-test-secret',
      SONAR_PROJECT_KEY: 'project',
      SONAR_ORGANIZATION: 'org',
      GITHUB_TOKEN: 'github-test-secret',
      TARGET_FORK: 'owner/target',
      OMEGA_API_KEY: 'omega-test-secret',
      RUNS_DIRECTORY: 'custom-runs',
      TARGET_REPO: 'target-repo',
      TARGET_BASE_BRANCH: 'main',
      WORKTREE_ROOT: 'worktrees',
      RUN_DURATION_MS: '23400000',
      ISSUE_REFRESH_MS: '1200000',
      STATE_DIRECTORY: 'state',
      TIRION_TIMEOUT_SECONDS: '1800',
      TIRION_PROVIDER_PROFILE: 'profile',
      MAX_TIRION_RUNS: '12',
      MAX_TIRION_COST_USD: '3',
      GATE_TIMEOUT_MS: '1200',
      GATE_POLL_INTERVAL_MS: '50',
    });

    expect(config.models).toEqual({ crew: 'crew-model', finalReview: 'final-model', tirion: 'tirion-model', tirionStrong: 'strong-model' });
    expect(config.aws).toEqual({ bearerToken: 'bedrock-test-secret', region: 'test-region-1' });
    expect(config.sonar.hostUrl).toBe('https://sonar.example.test/sonar');
    expect(config.github.targetFork).toBe('owner/target');
    expect(config.runsDirectory).toBe(resolve('custom-runs'));
    expect(config.target).toEqual({
      sourceRepo: resolve('target-repo'), worktreeRoot: resolve('worktrees'), baseBranch: 'main',
    });
    expect(config.run).toEqual({
      durationMs: 23_400_000,
      issueRefreshMs: 1_200_000,
      stateDirectory: resolve('state'),
      tirionTimeoutSeconds: 1800,
      providerProfile: 'profile',
    });
    expect(config.limits).toEqual({ maxTirionRuns: 12, maxTirionCostUsd: 3, gateTimeoutMs: 1200, gatePollIntervalMs: 50 });
    expect(configuredSecrets(config)).toEqual([
      'bedrock-test-secret',
      'nvidia-test-secret',
      'sonar-test-secret',
      'github-test-secret',
      'omega-test-secret',
    ]);
  });

  it('treats empty and whitespace-only non-secret settings as absent', () => {
    const config = loadConfig({ CREW_MODEL: '   ', AWS_BEARER_TOKEN_BEDROCK: '', SONAR_PROJECT_KEY: '' });
    expect(config.models.crew).toBe('moonshotai.kimi-k2.5');
    expect(config.aws.bearerToken).toBeUndefined();
    expect(config.sonar.projectKey).toBeUndefined();
  });

  it.each(['0', '-1', '1.5', 'not-a-number', '9007199254740992'])('rejects invalid integer %s', (value) => {
    expect(() => loadConfig({ MAX_TIRION_RUNS: value })).toThrow(/MAX_TIRION_RUNS/);
  });

  it.each([
    'not a URL',
    'ftp://sonar.example.test',
    'https://user:private@sonar.example.test',
    'https://sonar.example.test/?private=value',
    'https://sonar.example.test/#private',
  ])('rejects unsafe Sonar host URL %s', (value) => {
    expect(() => loadConfig({ SONAR_HOST_URL: value })).toThrow(/SONAR_HOST_URL/);
  });

  it('allows a local HTTP SonarQube URL', () => {
    expect(loadConfig({ SONAR_HOST_URL: 'http://localhost:9000/' }).sonar.hostUrl).toBe('http://localhost:9000');
  });
});
