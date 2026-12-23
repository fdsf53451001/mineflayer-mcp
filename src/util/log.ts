import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DATA } from '../config.ts';

export function dataDir(bot: string): string {
  const d = path.join(DATA, bot);
  mkdirSync(d, { recursive: true });
  return d;
}

// Append-only JSONL record per player: every action with its outcome, and what the reflexes did.
export class Trace {
  file: string;
  constructor(bot: string) {
    this.file = path.join(dataDir(bot), 'trace.jsonl');
  }
  write(kind: string, data: Record<string, unknown>) {
    try { appendFileSync(this.file, JSON.stringify({ t: new Date().toISOString(), kind, ...data }) + '\n'); } catch { /* ignore */ }
  }
}

export function log(bot: string, ...msg: unknown[]) {
  const ts = new Date().toTimeString().slice(0, 8);
  console.log(`${ts} [${bot}]`, ...msg);
}

export function clip(s: unknown, n: number): string {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

export const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
  const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(t); reject(signal!.reason ?? new Error('aborted')); };
  signal?.addEventListener('abort', onAbort, { once: true });
});

// poll until cond() is true or ms elapsed; returns whether it became true
export async function waitFor(cond: () => boolean, ms: number, step = 50): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await new Promise(r => setTimeout(r, step)); }
  return cond();
}
