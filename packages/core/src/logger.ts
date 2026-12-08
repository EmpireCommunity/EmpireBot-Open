import { isIP } from 'node:net';

import { type DestinationStream, pino } from 'pino';

import type { LogLevel } from './config/load.js';
import { REDACTED, Secret } from './secret.js';

export type LogFields = Readonly<Record<string, unknown>>;
export type LogDestination = DestinationStream;

export interface Logger {
  debug(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
  fatal(event: string, fields?: LogFields): void;
}

// Logs carry opaque ids and event types only (AGENTS.md, "Data protection"). Two filters: by key, for what is secret or
// personal whatever it looks like, and by shape, so that free text never gets through under another key.
// "message" names a text, but "messageId" only an id.
const SENSITIVE_KEY =
  /token|secret|passw|authorization|cookie|credential|csrf|session|key$|dsn|connectionstring|url|e-?mail|^ip$|ip_?addr|name$|nick|content|message(?!_?ids?$)|reason|text|body|payload|^data$|output|stack|detail|query|^sql$|values/i;
const OPAQUE_VALUE = /^[A-Za-z0-9_.:+-]{1,64}$/;
const DOTTED_QUAD = /\d{1,3}(?:\.\d{1,3}){3}/g;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})?$/;
const EVENT_TYPE = /^[a-z][a-z0-9_.-]{0,63}$/;
const MAX_DEPTH = 4;
const MAX_ITEMS = 50;

// An IPv4 address anywhere in the value. Every IPv6 address has two colons or more, and so do other things that are not
// an id or a code; a time is the one exception.
function looksLikeAddress(value: string): boolean {
  if ([...value.matchAll(DOTTED_QUAD)].some(([candidate]) => isIP(candidate) === 4)) return true;
  return value.indexOf(':') !== value.lastIndexOf(':') && !ISO_TIME.test(value);
}

function sanitizeText(value: string): string {
  return OPAQUE_VALUE.test(value) && !looksLikeAddress(value) ? value : REDACTED;
}

// A string code (database, system, library) or a numeric one: the JSON error codes of Discord are numbers.
function codeText(code: unknown): string {
  if (typeof code === 'string') return sanitizeText(code);
  return Number.isSafeInteger(code) ? String(code) : 'none';
}

/** An error is reduced to its class and code: messages, stacks and request URLs can quote values. */
export function errorSummary(error: unknown): { type: string; code: string } {
  const type = error instanceof Error ? error.constructor.name : typeof error;
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  return { type: sanitizeText(type), code: codeText(code) };
}

function sanitize(value: unknown, depth: number): unknown {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return sanitizeText(value);
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (value instanceof Error) return errorSummary(value);
  if (value instanceof Secret || typeof value !== 'object' || depth >= MAX_DEPTH) return REDACTED;
  if (Array.isArray(value)) return value.slice(0, MAX_ITEMS).map((item) => sanitize(item, depth + 1));
  // Maps, buffers and class instances are not plain records: dropped whole.
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return REDACTED;
  return sanitizeFields(value as LogFields, depth + 1);
}

function sanitizeFields(fields: LogFields, depth: number): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(fields)
      .slice(0, MAX_ITEMS)
      .map(([key, value]) => [key, SENSITIVE_KEY.test(key) ? REDACTED : sanitize(value, depth)]),
  );
}

export function createLogger(
  processName: string,
  level: LogLevel,
  destination?: DestinationStream,
): Logger {
  const options = { level, base: { process: processName }, timestamp: pino.stdTimeFunctions.isoTime };
  const base = destination ? pino(options, destination) : pino(options);
  const write =
    (method: LogLevel) =>
    (event: string, fields: LogFields = {}): void => {
      const type = EVENT_TYPE.test(event) ? event : 'log.invalid_event';
      base[method]({ ...sanitizeFields(fields, 0), event: type });
    };
  return {
    debug: write('debug'),
    info: write('info'),
    warn: write('warn'),
    error: write('error'),
    fatal: write('fatal'),
  };
}
