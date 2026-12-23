import type { Bot } from 'mineflayer';
import { fmtPos } from '../perception/world.ts';
import { type Body, worldChanges, describeChanges } from '../body/body.ts';
import { inventoryCounts, MASONRY } from '../perception/world.ts';
import type { Memory } from '../memory.ts';
import { clip, type Trace } from '../util/log.ts';

export type FailureCode = 'STUCK' | 'NO_PATH' | 'OPEN_WATER' | 'MISSING_TOOL' | 'MISSING_RESOURCE' | 'TIMEOUT' | 'INTERRUPTED' | 'FAILED';

export class ActionError extends Error {
  hint?: string;
  code: FailureCode;
  constructor(message: string, hint?: string, code: FailureCode = 'FAILED') {
    super(message);
    this.hint = hint;
    this.code = code;
  }
}
export class Interrupted extends Error {}

export interface ActionContext {
  bot: Bot;
  body: Body;
  signal: AbortSignal;
  memory: Memory;
  progress: (text: string) => void;   // short status, shown as "running: ..."
  check: () => void;                  // throws if interrupted
}

export interface ActionOutcome {
  ok: boolean;
  interrupted?: string;
  code?: FailureCode;
  summary: string;
  text: string;          // full text for the client
}

type ActionFn = (ctx: ActionContext) => Promise<string>;

interface Snapshot { dimension?: string; inv: Map<string, number>; pos: any; hp: number; food: number }

function snap(bot: Bot): Snapshot {
  return { dimension: bot.game?.dimension, inv: inventoryCounts(bot), pos: bot.entity?.position.clone(), hp: bot.health, food: bot.food };
}

function diff(a: Snapshot, b: Snapshot): string {
  const parts: string[] = [];
  const keys = new Set([...a.inv.keys(), ...b.inv.keys()]);
  const inv: string[] = [];
  for (const k of keys) {
    const d = (b.inv.get(k) ?? 0) - (a.inv.get(k) ?? 0);
    if (d) inv.push(`${d > 0 ? '+' : ''}${d} ${k}`);
  }
  if (inv.length) parts.push(`inventory ${inv.join(', ')}`);
  if (a.dimension && b.dimension && a.dimension !== b.dimension) {
    parts.push(`dimension ${a.dimension} → ${b.dimension}`);
  } else if (a.pos && b.pos) {
    const d = a.pos.distanceTo(b.pos);
    if (d >= 2) parts.push(`moved ${Math.round(d)}m to (${Math.floor(b.pos.x)},${Math.floor(b.pos.y)},${Math.floor(b.pos.z)})`);
  }
  if (Math.round(b.hp) !== Math.round(a.hp)) parts.push(`hp ${Math.round(a.hp)}→${Math.round(b.hp)}`);
  if (b.food !== a.food) parts.push(`food ${a.food}→${b.food}`);
  return parts.join('; ') || 'no change in inventory/position/health';
}

type Attempt = { key: string; result: string; code?: FailureCode };

// Distance and status text can vary even when the same request keeps failing.
export function repeatedFailure(history: Attempt[], key: string, code?: FailureCode) {
  if (!code || code === 'INTERRUPTED') return 0;
  let count = 0;
  for (const attempt of history.slice(-6).reverse()) {
    if (attempt.key !== key) continue;
    if (attempt.code !== code) break;
    count++;
  }
  return count;
}

// Runs one action at a time with an AbortSignal and a timeout; reports a verified outcome
// (before/after diff) and flags repeated identical calls with identical results.
export class ActionRunner {
  current: { name: string; args: any; ac: AbortController; started: number; status: string } | null = null;
  private history: Attempt[] = [];
  private body: Body;
  private memory: Memory;
  private trace: Trace;
  constructor(body: Body, memory: Memory, trace: Trace) { this.body = body; this.memory = memory; this.trace = trace; }

  runs = 0;      // how many have begun
  private settling = false;
  private pending?: AbortController;
  get busy() { return this.current !== null || !!this.pending || this.settling; }

  describe(): string | undefined {
    if (!this.current) return undefined;
    const s = Math.round((Date.now() - this.current.started) / 1000);
    return `${this.current.name}(${clip(JSON.stringify(this.current.args), 80)}) for ${s}s${this.current.status ? ' – ' + this.current.status : ''}`;
  }

  interrupt(reason: string) {
    this.pending?.abort(new Interrupted(reason));
    if (this.current && !this.current.ac.signal.aborted) this.current.ac.abort(new Interrupted(reason));
  }

  async run(name: string, args: any, fn: ActionFn, timeoutMs = 120_000): Promise<ActionOutcome> {
    this.interrupt(`replaced by ${name}`);
    const bot = this.body.bot;
    const ac = new AbortController();
    // A replacement can itself be cancelled while the previous snapshot settles.
    this.pending = ac;
    const unsubscribe = this.body.events.on(e => {
      if (e.kind === 'death' || e.kind === 'disconnect') ac.abort(new Interrupted(e.text));
    });
    while (!ac.signal.aborted && (this.current || this.settling)) await new Promise(r => setTimeout(r, 50));
    if (this.pending === ac) this.pending = undefined;
    if (ac.signal.aborted) {
      unsubscribe();
      const interrupted = ac.signal.reason.message;
      const summary = `cancelled before starting: ${interrupted}`;
      this.trace.write('action', { name, args, ok: false, code: 'INTERRUPTED', interrupted, summary, ms: 0 });
      return { ok: false, code: 'INTERRUPTED', interrupted, summary, text: `INTERRUPTED: ${summary}` };
    }
    let lastProgressLog = 0;
    const cur = { name, args, ac, started: Date.now(), status: '' };
    this.current = cur; this.runs++;
    const timeout = new Interrupted(`timed out after ${Math.round(timeoutMs / 1000)}s`);
    const timer = setTimeout(() => ac.abort(timeout), timeoutMs);
    // each action starts from the usual way of walking, whatever an interrupted one has left set
    const usual = (bot as any).usualMovements;
    // (nor the ground an interrupted fight kept to: left behind, it closes every cell lower than that fight to all walks)
    (bot as any).fightFloor = (bot as any).routeFloor = undefined;
    if (usual) {
      // building material is worth keeping, but not when there are stacks of it
      const have = inventoryCounts(bot), id = (n: string) => bot.registry.itemsByName[n]?.id as number, masonry = MASONRY.map(id);
      usual.scafoldingBlocks = usual.scafoldingBlocks.filter((x: number) => !masonry.includes(x)).concat(MASONRY.filter(n => (have.get(n) ?? 0) >= 64).map(id));
      (bot as any).pathfinder?.setMovements(usual);
    }
    const before = snap(bot);
    const ctx: ActionContext = {
      bot, body: this.body, signal: ac.signal, memory: this.memory,
      progress: (t) => {
        if (ac.signal.aborted || this.current !== cur) return;
        // keep a sparse record of what long actions were doing (for diagnosing slow or stuck runs)
        if (t !== cur.status && Date.now() - lastProgressLog > 2000) { lastProgressLog = Date.now(); this.trace.write('progress', { action: name, status: t, pos: fmtPos(this.body.bot.entity.position) }); }
        cur.status = t; if (process.env.DEBUG) console.log(`  ${new Date().toTimeString().slice(0, 8)} [${name}] ${t}`);
      },
      check: () => { if (ac.signal.aborted) throw ac.signal.reason ?? new Interrupted('interrupted'); },
    };
    let ok = true, interrupted: string | undefined, summary: string;
    let hint: string | undefined, code: FailureCode | undefined;
    try {
      // race against the abort signal: some mineflayer calls ignore cancellation, the runner must not hang on them
      const work = fn(ctx);
      work.catch(() => {});
      const aborted = new Promise<never>((_, rej) => {
        if (ac.signal.aborted) rej(ac.signal.reason);
        ac.signal.addEventListener('abort', () => rej(ac.signal.reason), { once: true });
      });
      aborted.catch(() => {});
      summary = await Promise.race([work, aborted]);
      if (ac.signal.aborted) throw ac.signal.reason;
    } catch (err: any) {
      ok = false;
      const reason = ac.signal.aborted ? ac.signal.reason : err;
      code = reason === timeout ? 'TIMEOUT' : reason instanceof Interrupted ? 'INTERRUPTED'
        : reason instanceof ActionError ? reason.code : 'FAILED';
      if (reason === timeout) {
        summary = `failed: ${timeout.message}`;
        hint = 'Check what changed before retrying. Split long work into smaller steps or resolve missing prerequisites.';
      } else if (reason instanceof Interrupted) { interrupted = reason.message; summary = `interrupted: ${reason.message}`; }
      else { summary = `failed: ${err?.message ?? String(err)}`; hint = err?.hint; }
      if (cur.status) summary += ` (was: ${cur.status})`;
    } finally {
      clearTimeout(timer);
      unsubscribe();
      cleanup(bot);
      this.settling = true;
      this.current = null;
    }
    // Keep the next action out of this snapshot while late updates and abort handlers settle.
    try {
      await new Promise(r => setTimeout(r, 120));
    } finally {
      this.settling = false;
    }
    const after = snap(bot);
    const secs = Math.round((Date.now() - cur.started) / 1000);
    let text = `${ok ? 'OK' : interrupted ? 'INTERRUPTED' : 'FAILED'}: ${summary}${secs >= 5 ? ` [took ${secs}s]` : ''}\nchanges: ${diff(before, after)}`;
    if (code) text += `\nreason: ${code}`;
    if (hint) text += `\nhint: ${hint}`;

    const key = name + JSON.stringify(Object.entries(args ?? {}).sort(([a], [b]) => a.localeCompare(b)));
    const sameResult = summary.replace(/\d+s\b/g, '');
    const repeats = [...this.history].reverse().findIndex(h => h.key !== key || h.result !== sameResult);
    const n = repeats === -1 ? this.history.length : repeats;
    const failures = repeatedFailure(this.history, key, code);
    if (failures) text += `\nRepeated failure (${failures + 1}× ${code}). Identify the obstacle and change a prerequisite, route or target before retrying.`;
    else if (n >= 1 && (!ok || /^no change/.test(diff(before, after)))) text += `\nwarning: this exact call already returned this same result ${n} time(s) in a row – repeating it is unlikely to help; change the approach (different target, location, tool, or read a skill).`;
    this.history.push({ key, result: sameResult, code });
    if (this.history.length > 30) this.history.shift();

    // what this action changed in the world, so that the client is told where it dug and built
    const mine = this.body.bot ? worldChanges(this.body.bot).filter(c => c.by === 'me' && c.t >= cur.started) : [];
    const changes = mine.length ? describeChanges(mine) : '';
    if (changes) text += `\nworld changes by this action: ${changes}`;
    this.trace.write('action', { name, args, ok, code, hint, interrupted, summary, ms: Date.now() - cur.started, ...(changes ? { changes, dimension: before.dimension } : {}) });
    return { ok, code, interrupted, summary, text };
  }
}

export function cleanup(bot: Bot) {
  try { (bot as any).pathfinder?.stop(); (bot as any).pathfinder?.setGoal(null); } catch { /* ignore */ }
  try { bot.clearControlStates(); } catch { /* ignore */ }
  try { if ((bot as any).targetDigBlock) bot.stopDigging(); } catch { /* ignore */ }
  try { (bot as any).deactivateItem?.(); } catch { /* ignore */ }
}
