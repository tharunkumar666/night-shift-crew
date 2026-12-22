import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export const REDACTED = '[REDACTED]';

const SENSITIVE_KEY = /token|secret|password|passwd|authorization|credential|api[-_]?key|access[-_]?key/i;
const TOKEN_COUNT_KEY = /^(?:input|output|total)[_-]?tokens$/i;
const TOKEN_COUNT_ASSIGNMENT = /^(?:input|output|total)[_-]?tokens["']?\s*[:=]\s*\d+$/i;
const AUTHORIZATION_SECRET = /(\bAuthorization\b["']?\s*[:=]\s*)(?:Bearer\s+)?(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi;
// Starts only at the beginning of a name, so a long log line cannot make this slow.
const INLINE_SECRET = /(?<![\w-])(?=[\w-]*(?:TOKEN|SECRET|PASSWORD|PASSWD|AUTHORIZATION|CREDENTIAL|API[-_]?KEY|ACCESS[-_]?KEY))([\w-]+["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi;
const BEARER_SECRET = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;

export function redactText(message: string, secrets: Iterable<string> = []): string {
  let redacted = message;
  const values = [...new Set(secrets)]
    .filter((value) => value.length > 0)
    .sort((left, right) => right.length - left.length);

  for (const value of values) {
    redacted = redacted.split(value).join(REDACTED);
  }

  return redacted
    .replace(AUTHORIZATION_SECRET, `$1${REDACTED}`)
    .replace(INLINE_SECRET, (match: string, prefix: string) =>
      TOKEN_COUNT_ASSIGNMENT.test(match) ? match : `${prefix}${REDACTED}`,
    )
    .replace(BEARER_SECRET, `Bearer ${REDACTED}`);
}

function isNumericTokenCount(key: string, value: unknown): boolean {
  return TOKEN_COUNT_KEY.test(key) && typeof value === 'number' && Number.isFinite(value);
}

/** Convert a value to JSON-safe data while removing credential fields and known secret values. */
export function redactSecrets(value: unknown, secrets: Iterable<string> = []): unknown {
  const secretValues = [...secrets];
  const ancestors = new WeakSet<object>();

  function visit(item: unknown): unknown {
    if (typeof item === 'string') {
      return redactText(item, secretValues);
    }
    if (typeof item === 'bigint') {
      return item.toString();
    }
    if (item instanceof Error) {
      return {
        name: item.name,
        message: redactText(item.message, secretValues),
      };
    }
    if (item instanceof Date) {
      return item.toISOString();
    }
    if (item === null || typeof item !== 'object') {
      return item;
    }
    if (ancestors.has(item)) {
      return '[Circular]';
    }

    ancestors.add(item);
    try {
      if (Array.isArray(item)) {
        return item.map(visit);
      }

      return Object.fromEntries(
        Object.entries(item)
          .filter(([, entryValue]) => entryValue !== undefined)
          .map(([key, entryValue]) => [
            key,
            SENSITIVE_KEY.test(key) && !isNumericTokenCount(key, entryValue) ? REDACTED : visit(entryValue),
          ]),
      );
    } finally {
      ancestors.delete(item);
    }
  }

  return visit(value);
}

export interface LoggerOptions {
  readonly filePath: string;
  readonly secrets?: Iterable<string>;
  readonly now?: () => Date;
  readonly mirror?: (line: string) => void;
}

export class RunLogger {
  #filePath: string;
  readonly #secrets: readonly string[];
  readonly #now: () => Date;
  readonly #mirror: ((line: string) => void) | undefined;

  constructor(options: LoggerOptions) {
    this.#filePath = options.filePath;
    this.#secrets = [...(options.secrets ?? [])];
    this.#now = options.now ?? (() => new Date());
    this.#mirror = options.mirror;
    mkdirSync(dirname(options.filePath), { recursive: true });
  }

  setFilePath(filePath: string): void {
    this.#filePath = filePath;
    mkdirSync(dirname(filePath), { recursive: true });
  }

  debug(message: string, fields: Record<string, unknown> = {}): void {
    this.write('debug', message, fields);
  }

  info(message: string, fields: Record<string, unknown> = {}): void {
    this.write('info', message, fields);
  }

  warn(message: string, fields: Record<string, unknown> = {}): void {
    this.write('warn', message, fields);
  }

  error(message: string, fields: Record<string, unknown> = {}): void {
    this.write('error', message, fields);
  }

  write(level: LogLevel, message: string, fields: Record<string, unknown> = {}): void {
    const entry = {
      timestamp: this.#now().toISOString(),
      level,
      message: redactText(message, this.#secrets),
      fields: redactSecrets(fields, this.#secrets),
    };
    const line = JSON.stringify(entry);
    appendFileSync(this.#filePath, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
    this.#mirror?.(line);
  }
}
