import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

const truthy = /^(1|true|yes|y|on|debug)$/i;

export function isDevLogEnabled(): boolean {
  return truthy.test(process.env.QWENPROXY_DEV_LOG || '') ||
    truthy.test(process.env.DEV_LOG || '') ||
    (process.env.LOG_LEVEL || '').toLowerCase() === 'debug';
}

function redactString(value: string): string {
  return value
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/(token=)[^;\s]+/gi, '$1[REDACTED]')
    .replace(/(password["'\s:=]+)[^,"'\s}]+/gi, '$1[REDACTED]')
    .replace(/(api[_-]?key["'\s:=]+)[^,"'\s}]+/gi, '$1[REDACTED]');
}

function sanitize(value: any): any {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map(sanitize);
  if (typeof value === 'object') {
    const out: Record<string, any> = {};
    for (const [key, val] of Object.entries(value)) {
      if (/cookie|authorization|password|token|api[_-]?key|secret/i.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = sanitize(val);
      }
    }
    return out;
  }
  return String(value);
}

function logPath(): string {
  const dir = process.env.QWENPROXY_LOG_DIR || path.resolve('logs');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'qwenproxy-dev.log');
}

export function devLog(event: string, data: Record<string, any> = {}) {
  if (!isDevLogEnabled()) return;
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    event,
    ...sanitize(data)
  });
  fs.appendFileSync(logPath(), line + '\n', 'utf8');
}

export function hashText(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

export function snippet(text: string, max = 800): string {
  const clean = redactString(text || '');
  return clean.length > max ? clean.slice(0, max) + `... [truncated ${clean.length - max} chars]` : clean;
}
