import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REDACTED, RunLogger, redactSecrets, redactText } from '../src/log.js';

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'night-log-'));
});
afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

describe('redaction', () => {
  it('removes configured values, inline credentials, and bearer credentials', () => {
    const message = 'using literal-secret; NVIDIA_API_KEY=inline-secret Authorization: Bearer bearer-secret';
    const result = redactText(message, ['literal-secret']);
    expect(result).not.toContain('literal-secret');
    expect(result).not.toContain('inline-secret');
    expect(result).not.toContain('bearer-secret');
    expect(result).toContain(REDACTED);
  });

  it('redacts sensitive keys recursively without hiding a project key', () => {
    const result = redactSecrets({
      token: 'value',
      nested: { apiKey: 'value', projectKey: 'public-project' },
      list: ['literal-secret', { password: 'value' }],
    }, ['literal-secret']);
    expect(result).toEqual({
      token: REDACTED,
      nested: { apiKey: REDACTED, projectKey: 'public-project' },
      list: [REDACTED, { password: REDACTED }],
    });
  });

  it('handles errors, dates, big integers, undefined fields, and circular objects', () => {
    const circular: { name: string; self?: unknown } = { name: 'circle' };
    circular.self = circular;
    const repeated = { message: 'literal-secret' };
    const result = redactSecrets({
      error: new Error('failed with literal-secret'),
      date: new Date('2026-01-02T03:04:05.000Z'),
      count: 12n,
      omitted: undefined,
      circular,
      first: repeated,
      second: repeated,
    }, ['literal-secret']);

    expect(result).toEqual({
      error: { name: 'Error', message: `failed with ${REDACTED}` },
      date: '2026-01-02T03:04:05.000Z',
      count: '12',
      circular: { name: 'circle', self: '[Circular]' },
      first: { message: REDACTED },
      second: { message: REDACTED },
    });
  });
});

describe('RunLogger', () => {
  it('writes timestamped JSON lines and mirrors only their redacted form', () => {
    const filePath = join(directory, 'nested', 'night.log');
    const mirror = vi.fn();
    const logger = new RunLogger({
      filePath,
      secrets: ['literal-secret'],
      now: () => new Date('2026-01-02T03:04:05.000Z'),
      mirror,
    });

    logger.debug('debug');
    logger.info('received literal-secret', { token: 'another-secret', safe: 1 });
    logger.warn('warning');
    logger.error('failure', { error: new Error('literal-secret') });

    const contents = readFileSync(filePath, 'utf8');
    const lines = contents.trim().split('\n');
    expect(lines).toHaveLength(4);
    expect(contents).not.toContain('literal-secret');
    expect(contents).not.toContain('another-secret');
    for (const [index, line] of lines.entries()) {
      expect(JSON.parse(line).timestamp).toBe('2026-01-02T03:04:05.000Z');
      expect(JSON.parse(line).level).toBe(['debug', 'info', 'warn', 'error'][index]);
    }
    expect(mirror.mock.calls.map(([line]) => `${line}\n`).join('')).toBe(contents);
  });

  it('redacts named secrets anywhere in a line and stays fast on long lines', () => {
    expect(redactText('foo: MY_API_KEY=abc next')).toBe(`foo: MY_API_KEY=${REDACTED} next`);
    expect(redactText('{"db_password": "a b", "input_tokens": 12}')).toBe(`{"db_password": ${REDACTED}, "input_tokens": 12}`);
    const started = performance.now();
    redactText(`${'a'.repeat(200_000)} ${'token'.repeat(20_000)}`);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('retargets the same logger without losing its clock, mirror, or redaction', () => {
    const mirror = vi.fn();
    const logger = new RunLogger({
      filePath: join(directory, 'first.log'),
      secrets: ['literal-secret'],
      now: () => new Date('2026-01-02T03:04:05.000Z'),
      mirror,
    });
    logger.info('first');
    logger.setFilePath(join(directory, 'nested', 'second.log'));
    logger.info('literal-secret');

    expect(readFileSync(join(directory, 'first.log'), 'utf8')).toContain('first');
    const second = readFileSync(join(directory, 'nested', 'second.log'), 'utf8');
    expect(second).toContain('2026-01-02T03:04:05.000Z');
    expect(second).toContain(REDACTED);
    expect(second).not.toContain('literal-secret');
    expect(mirror).toHaveBeenCalledTimes(2);
  });
});
