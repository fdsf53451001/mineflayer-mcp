import pf, { type Movements } from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import type { Bot } from 'mineflayer';
import type { Block } from 'prismarine-block';
import { enclosureHint, openings } from '../perception/room.ts';
import { ApproachProgress, RouteProgress } from './progress.ts';
import { sleep } from '../util/log.ts';
import { ActionError, type ActionContext } from './runtime.ts';
import { fmtPos, isHostile, routeSightings, scanBlocks, websRound, SPARE, standingCell, standsAt, clouds, cloudEdge } from '../perception/world.ts';
import { dirTo, isBuilt, unmarkBuilt } from '../body/body.ts';

const { goals } = pf as any;
export { goals };

interface RouteOptions {
  stuckMs?: number;
  thinkMs?: number;   // the longest a search may take before the player walks what it has found
  label?: string;
  stopAtOpenWater?: boolean;
  checkDig?: () => ActionError | undefined;
  onTravel?: () => void;
}

// Run a pathfinder goal with abort support and stuck detection. pathfinder.stop() does not settle
// goto() while a path is still being computed, so we race our own stuck/abort promise and clear the goal.
// Walk to a goal. When the pathfinder makes no progress for a few seconds (it sometimes plans moves the body
// cannot execute, e.g. a diagonal jump between two blocks), step out straight in a free direction and replan.
// For a walk that is not worth changing the world for (to a drop, after a mob): it neither digs nor places blocks.
// Returns what puts the usual movements back.
export function walkOnly(bot: Bot): () => void {
  const pf = (bot as any).pathfinder, usual = pf?.movements;
  if (!usual) return () => {};
  const m = Object.create(usual);
  m.canDig = false; m.scafoldingBlocks = []; m.allow1by1towers = false;
  pf.setMovements(m);
  // (an interrupted walk comes to this line after the next action has begun: only what is still its own is undone)
  return () => { if (pf.movements === m) pf.setMovements(usual); };
}

// What the walks of an action spent their time on. A long one says so in its result: the player sees why it took so
// long, and what it cost.
interface WalkLog { began: number; dug: number; placed: number; searched: number; still: number }
const walkLogs = new WeakMap<ActionContext, WalkLog>();
function logWalk(ctx: ActionContext): () => void {
  const { bot } = ctx, now = Date.now();
  const log = walkLogs.get(ctx) ?? { began: now, dug: 0, placed: 0, searched: 0, still: 0 };
  walkLogs.set(ctx, log);
  let from = bot.entity.position.clone(), since = now;
  const on: Record<string, (x: any) => void> = {
    diggingCompleted: () => { log.dug++; },
    blockPlaced: () => { log.placed++; },
    path_update: r => { log.searched += r.time ?? 0; },
    move: () => { if (bot.entity.position.distanceTo(from) > 0.5) { stood(); from = bot.entity.position.clone(); since = Date.now(); } },
  };
  const stood = () => { log.still = Math.max(log.still, Date.now() - since); };
  for (const [event, f] of Object.entries(on)) bot.on(event as any, f);
  return () => { stood(); for (const [event, f] of Object.entries(on)) bot.removeListener(event as any, f); };
}
function walkCost(ctx: ActionContext): string {
  const log = walkLogs.get(ctx);
  if (!log) return '';
  const s = (ms: number) => Math.round(ms / 1000), all = s(Date.now() - log.began);
  if (all < 15 || (log.dug + log.placed < 5 && log.searched < 3000 && log.still < 5000)) return '';
  const parts = [log.dug && `dug ${log.dug}`, log.placed && `placed ${log.placed}`, s(log.searched) && `searched ${s(log.searched)}s`, s(log.still) > 2 && `stood still up to ${s(log.still)}s`];
  return ` (in ${all}s: ${parts.filter(Boolean).join(', ')})`;
}

// A walk never breaks what the player built: say so to who stands between such walls.
function ownWalls(bot: Bot): string {
  const here = bot.entity.position.floored(), walls = [[1, 0], [-1, 0], [0, 1], [0, -1]].flatMap(([x, z]) => [1, 0].map(y => here.offset(x, y, z))).filter(q => solid(bot, q) && isBuilt(bot, q));
  return walls.length < 2 ? '' : `you stand between walls that you built (${walls.slice(0, 4).map(q => fmtPos(q)).join(', ')}), and a walk never breaks those: dig the way out yourself; or `;
}

// Where the walks of the last minutes stopped dead, and on which step: the next call would lead into the same one.
export type Stall = Vec3 & { to?: Vec3; when?: number; dimension?: string };
const stallsOf = new WeakMap<Bot, Stall[]>();
function knownStalls(bot: Bot): Stall[] {
  const recent = (stallsOf.get(bot) ?? []).filter(s => Date.now() - s.when! < 5 * 60_000 && s.dimension === bot.game?.dimension);
  stallsOf.set(bot, recent);
  return recent;
}

export async function gotoGoal(ctx: ActionContext, goal: any, opts: RouteOptions = {}): Promise<void> {
  const done = logWalk(ctx);
  try { await walkTo(ctx, goal, opts); } finally { done(); }
}

async function walkTo(ctx: ActionContext, goal: any, opts: RouteOptions): Promise<void> {
  ctx.check();
  const stuckMs = opts.stuckMs ?? 10_000;
  const soft = Math.min(3000, stuckMs);
  // the pathfinder never plans upward moves inside water: from under water, swim to the surface first.
  // Under a ceiling, let the route lead sideways (the swim handler keeps rising once the column is open).
  await surface(ctx).catch(err => { if (!(err instanceof ActionError) || err.code !== 'STUCK') throw err; });
  const pathfinder = ctx.bot.pathfinder;
  const original = pathfinder.movements;
  // (read once: an interrupted walk may put it back only after the next one has begun)
  const usualTime: number = (pathfinder as any).usualThinkTimeout ??= pathfinder.thinkTimeout;
  // a walk that is not to stand still for long (to a drop, to a mob) does not think for long either
  pathfinder.thinkTimeout = Math.min(usualTime, stuckMs, opts.thinkMs ?? Infinity);
  const stalls = knownStalls(ctx.bot);
  const stopped: Vec3[] = [];   // the places this walk stopped at
  let wetStall: Vec3 | undefined;
  let retry: Movements | undefined;
  const goalY = goal?.y ?? goal?.pos?.y;
  (ctx.bot as any).routeFloor = Math.min(ctx.bot.entity.position.y, goalY ?? Infinity) - 6;
  const avoidStalls = () => { if (!retry) pathfinder.setMovements(retry = recoveryMovements(original, stalls)); };
  if (stalls.length) avoidStalls();
  try {
    for (let attempt = 0; ; attempt++) {
      const last = attempt >= 2 || soft >= stuckMs;
      try { return await gotoOnce(ctx, goal, { ...opts, stuckMs: last ? stuckMs : soft }); }
      catch (err: any) {
        ctx.check();
        if (err?.code === 'STUCK' && await cutWebs(ctx)) continue;
        if (last || !(err instanceof ActionError)) throw err;
        if ((err.code === 'NO_PATH' || err.code === 'STUCK') && (ctx.bot.entity as any).isInWater) {
          const here = ctx.bot.entity.position;
          if (wetStall && wetStall.distanceTo(here) < 5) {
            err.hint = 'Returned to the same water obstacle. Try dry ground with go_to(surface=true) or approach from another direction.';
            throw err;
          }
          wetStall = here.clone();
          // (the step that failed is not taken again: past a corner a swimmer makes no way against a current)
          const step = (err as Stuck).step;
          if (step) { stalls.push(Object.assign(standsAt(ctx.bot), { to: standingCell(step), when: Date.now(), dimension: ctx.bot.game?.dimension })); avoidStalls(); }
          await surface(ctx);
          const gp = goal?.pos ?? (goal?.x != null ? { x: goal.x, z: goal.z } : goal?.entity?.position);
          if (await toShore(ctx, gp)) continue;
        }
        if (err.code !== 'STUCK') throw err;
        // A sidestep alone often leads A* right back to the same impossible jump.
        const cell = standsAt(ctx.bot), step = (err as Stuck).step;
        // three tries for one place, not for a whole journey
        if (stopped.every(p => p.distanceTo(cell) > 4)) attempt = 0;
        stopped.push(cell);
        ctx.progress(`stuck${step ? ` on the step ${describeStep(ctx.bot, step)}` : ''}, stepping aside (${attempt + 1})`);
        // the step done by hand is behind us; one that was dug or built is no obstacle to the next walk either
        const byHand = !!step && await stepAlong(ctx, step);
        if (byHand && (step.dig.length || step.put.length)) continue;
        stalls.push(Object.assign(cell, { to: step && standingCell(step), when: Date.now(), dimension: ctx.bot.game?.dimension }));
        avoidStalls();
        if (!byHand) await unstick(ctx, goal, attempt);
      }
    }
  } finally {
    (ctx.bot as any).routeFloor = undefined;
    pathfinder.thinkTimeout = usualTime;
    if (retry && pathfinder.movements === retry) pathfinder.setMovements(original);
  }
}

// Out of the cobwebs round the body: no route leads on while it hangs in one, or jumps into one with every step up.
async function cutWebs(ctx: ActionContext): Promise<boolean> {
  const { bot } = ctx, webs = websRound(bot, 0.6);
  if (!webs.length) return false;
  ctx.progress(`cutting the cobweb at ${fmtPos(webs[0])}`);
  bot.clearControlStates();
  for (let i = 0; i < 80 && !bot.entity.onGround; i++) await sleep(50, ctx.signal);   // (sinking out of it: digging in the air takes 5x as long)
  if (!bot.entity.onGround && !bot.inventory.items().some(i => /_sword$|^shears$/.test(i.name))) return false;   // (100 s by hand)
  const { digBlockAt } = await import('./gather.ts');
  let cut = 0;
  for (const w of webs) if (await digBlockAt(ctx, w, { byHand: { count: 0 }, inPlace: true }).catch(() => { ctx.check(); return false; })) cut++;
  return cut > 0;
}

// Keep all existing movement restrictions. During retries, make climbs near a
// stall, and the very step that failed, expensive, so a longer route around a ledge wins over repeating the jump.
export function recoveryMovements(original: Movements, stalls: Stall[]): Movements {
  const retry: Movements = Object.create(original);
  retry.allowParkour = false;
  retry.getNeighbors = node => {
    const moves = original.getNeighbors.call(retry, node);
    for (const move of moves) {
      if (stalls.some(p => p.to && p.x === node.x && p.y === node.y && p.z === node.z && p.to.x === move.x && p.to.y === move.y && p.to.z === move.z)) {
        move.cost += 50;
        continue;
      }
      if (move.y <= node.y) continue;
      if (stalls.some(p => Math.abs(node.y - p.y) <= 1 && Math.hypot(node.x - p.x, node.z - p.z) <= 2.5)) {
        move.cost += 25;
      }
    }
    return moves;
  };
  return retry;
}

function headUnderWater(bot: Bot): boolean {
  const b = bot.blockAt(bot.entity.position.offset(0, 1.62, 0));
  return !!b && (b.name === 'water' || (b.getProperties() as any).waterlogged === true || b.name === 'bubble_column');
}

// Break a natural block sealing the water column overhead (ice on a frozen lake) when the air and health
// left cover the dig. Digging while floating is 5x slower than standing, so from the bottom unless the
// bot is already pressed under the block; never the bot's own blocks (e.g. its bridge) or protected ones.
async function breakSeal(ctx: ActionContext, b: Block, from: 'bottom' | 'here'): Promise<boolean> {
  const { bot } = ctx;
  const { mayDig } = await import('./gather.ts');
  if (isBuilt(bot, b.position) || !mayDig(bot, b.position)) return false;
  const tool = bot.pathfinder.bestHarvestTool(b);
  const budget = Math.max(0, bot.oxygenLevel ?? 20) * 750 + (bot.health - 6) * 500;
  const ms = b.digTime(tool?.type ?? null, false, true, from === 'here', tool?.enchants ?? [], bot.entity.effects);
  const inReach = () => bot.entity.position.offset(0, 1.62, 0).distanceTo(b.position.offset(0.5, 0.5, 0.5)) <= 4.5;
  if (ms >= budget) return false;
  if (from === 'bottom') {
    bot.setControlState('jump', false);
    for (let i = 0; i < 20 && !bot.entity.onGround; i++) { ctx.check(); await sleep(150, ctx.signal); }
  }
  if (!inReach()) return false;
  if (tool) await bot.equip(tool, 'hand').catch(() => {});
  ctx.check();
  await bot.dig(b, true);
  return true;
}

export async function surface(ctx: ActionContext) {
  const { bot } = ctx;
  if (!headUnderWater(bot)) return;
  ctx.progress('swimming up for air');
  try { await toAir(ctx); } finally { if (!ctx.signal.aborted) ctx.progress('had to breathe'); }
}

// The nearest place with air to breathe that can be swum to, and the way there: straight up mostly, but round the
// corner where the player is under a ceiling. null = none near.
export function wayToAir(at: (p: Vec3) => { name: string; boundingBox: string } | null, from: Vec3, reach = 14): Vec3[] | null {
  const pass = (p: Vec3) => { const b = at(p); return !!b && b.boundingBox === 'empty' && b.name !== 'lava'; };
  const seen = new Set([from.toString()]);
  let edge: Vec3[][] = [[from]];
  for (let n = 0; n <= reach && edge.length; n++) {
    const next: Vec3[][] = [];
    for (const way of edge) {
      const p = way[way.length - 1], head = p.offset(0, 1, 0);
      if (pass(head) && /air$/.test(at(head)!.name)) return way;
      for (const [x, y, z] of [[0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0]]) {
        const q = p.offset(x, y, z);
        if (seen.has(q.toString()) || !pass(q) || !pass(q.offset(0, 1, 0))) continue;
        seen.add(q.toString());
        next.push([...way, q]);
      }
    }
    edge = next;
  }
  return null;
}

async function toAir(ctx: ActionContext) {
  const { bot } = ctx;
  const way = wayToAir(p => bot.blockAt(p), bot.entity.position.floored());
  try {
    for (const c of way ?? []) {
      for (const until = Date.now() + 1500; headUnderWater(bot) && Date.now() < until;) {
        ctx.check();
        const to = c.offset(0.5, 0, 0.5).minus(bot.entity.position), side = Math.hypot(to.x, to.z);
        if (side < 0.3 && Math.abs(to.y) < 0.6) break;
        if (side > 0.15) await bot.look(Math.atan2(-to.x, -to.z), 0, true);
        bot.setControlState('forward', side > 0.15);
        bot.setControlState('jump', to.y > -0.3);
        await sleep(50, ctx.signal);
      }
    }
  } finally { bot.setControlState('forward', false); bot.setControlState('jump', false); }
  if (!headUnderWater(bot)) return;
  // a solid block over the water column cannot be swum through: break it, or hand control back at once
  const head = bot.entity.position.offset(0, 1.62, 0).floored();
  for (let dy = 1; dy <= 3; dy++) {
    const b = bot.blockAt(head.offset(0, dy, 0));
    if (b?.name === 'water' || b?.name === 'bubble_column') continue;
    if (!b || b.boundingBox !== 'block') break;
    if (await breakSeal(ctx, b, 'bottom')) break;
    throw new ActionError(`under water with ${b.name} at ${fmtPos(b.position)} sealing the way up (air ${bot.oxygenLevel}/20)`,
      'swim sideways to open water or dig the block above at once', 'STUCK');
  }
  const end = Date.now() + 15_000;
  let best = bot.entity.position.y, rose = Date.now();
  bot.setControlState('jump', true);
  try {
    while (headUnderWater(bot) && Date.now() < end) {
      ctx.check(); await sleep(150);
      if (bot.entity.position.y > best + 0.3) { best = bot.entity.position.y; rose = Date.now(); }
      // bobbing at the waterline with open air just above: surfaced
      else if (bot.blockAt(bot.entity.position.offset(0, 2.62, 0))?.name === 'air') return;
      // something overhead (often a block the bot just placed) stops the ascent: do not hold breath for 15 s
      else if (Date.now() - rose > 2500) {
        const lid = bot.blockAt(bot.entity.position.offset(0, 1.62, 0).floored().offset(0, 1, 0));
        if (lid?.boundingBox === 'block' && await breakSeal(ctx, lid, 'here')) { rose = Date.now(); continue; }
        throw new ActionError(`cannot swim up at ${fmtPos(bot.entity.position)}: something blocks the way up (air ${bot.oxygenLevel}/20)`,
          'swim sideways to open water or dig the block above at once', 'STUCK');
      }
    }
  } finally { bot.setControlState('jump', false); }
}

// Climb out of water onto the nearest bank (the pathfinder cannot leave water onto a 1-block ledge).
async function toShore(ctx: ActionContext, toward?: { x: number; z: number }): Promise<boolean> {
  const { bot } = ctx;
  const f = bot.entity.position.floored();
  let best: Vec3 | null = null, bestScore = Infinity;
  for (let dx = -10; dx <= 10; dx++) for (let dz = -10; dz <= 10; dz++) for (const dy of [0, 1, 2]) {
    const q = f.offset(dx, dy, dz);
    const below = bot.blockAt(q.offset(0, -1, 0)), at = bot.blockAt(q), head = bot.blockAt(q.offset(0, 1, 0));
    if (!below || below.boundingBox !== 'block' || below.name === 'water' || at?.name !== 'air' || head?.name !== 'air') continue;
    const d = Math.hypot(dx, dz);
    const score = d + (toward ? 0.3 * Math.hypot(q.x - toward.x, q.z - toward.z) : 0);
    if (score < bestScore) { bestScore = score; best = q; }
  }
  if (!best) return false;
  ctx.progress(`swimming to the shore at ${fmtPos(best)}`);
  const end = Date.now() + 12_000;
  try {
    while (Date.now() < end) {
      ctx.check();
      // Holding jump on dry ground can skip every landing between polls.
      // Let the bot settle on the bank before handing motion back to A*.
      const wet = !!(bot.entity as any).isInWater;
      if (!wet && bot.entity.onGround) return true;
      if (!wet && bot.entity.position.y >= best.y && bot.entity.position.xzDistanceTo(best.offset(0.5, 0, 0.5)) < 0.7) {
        bot.clearControlStates();
        await sleep(50, ctx.signal);
        continue;
      }
      await bot.lookAt(best.offset(0.5, 1, 0.5), true);
      ctx.check();
      bot.setControlState('forward', true); bot.setControlState('jump', wet);
      await sleep(100, ctx.signal);
    }
  } finally { bot.clearControlStates(); }
  if (bot.entity.onGround && !(bot.entity as any).isInWater) return true;
  // A flooded pit whose rim is just above the float line cannot be swum out of. Raise its floor with a spare
  // block: standing in water one deep, the rim is an ordinary jump.
  return raiseFloor(ctx);
}

// In water over the head: put a spare block under the feet, so the player stands a block higher. Used to get out
// of a flooded pit, and before breaking a hard block (under water and afloat a dig takes up to 25 times longer).
export async function raiseFloor(ctx: ActionContext): Promise<boolean> {
  const { bot } = ctx;
  const spare = bot.inventory.items().find(i => SPARE.includes(i.name));
  if (!spare) return false;
  const { placeAt } = await import('./build.ts');
  const isWater = (v: Vec3) => bot.blockAt(v)?.name === 'water';
  let raised = false;
  bot.setControlState('jump', true);
  try {
    await sleep(1200, ctx.signal);
    // from the bottom up: a cell with water on every side has nothing to attach to
    for (let i = 0; i < 4; i++) {
      const under = bot.entity.position.floored().offset(0, -1, 0);
      if (!isWater(under)) break;
      const cell = under.clone();
      while (under.y - cell.y < 3 && isWater(cell.offset(0, -1, 0))) cell.y--;
      ctx.progress(`raising the floor under water at ${fmtPos(cell)}`);
      if (await placeAt(ctx, spare.name, cell).catch(() => 'no_support') !== 'placed') break;
      raised = true;
      bot.setControlState('jump', true);
      await sleep(300, ctx.signal);
    }
  } finally { bot.clearControlStates(); }
  if (!raised) return false;
  await sleep(600, ctx.signal);
  return bot.entity.onGround;
}
export { headUnderWater };


// A step of a route as it was planned: the pathfinder takes the work off the node as it begins it.
interface Step { x: number; y: number; z: number; dig: Vec3[]; put: (Vec3 & { use?: boolean })[] }
class Stuck extends ActionError { step?: Step }
const plan = (node: any): Step => Object.assign(node, {
  dig: node.toBreak.map((b: any) => new Vec3(b.x, b.y, b.z)),
  put: node.toPlace.map((b: any) => Object.assign(new Vec3(b.x + b.dx, b.y + b.dy, b.z + b.dz), { use: !!b.useOne })),
});
const stepCell = (s: Step) => new Vec3(Math.floor(s.x), Math.floor(s.y), Math.floor(s.z));
// The cell as the search counts it: whoever stands on soul sand, farmland or a slab is in the one above that block.
const solid = (bot: Bot, p: Vec3) => bot.blockAt(p)?.boundingBox === 'block';
const inTheWay = (bot: Bot, p: Vec3) => solid(bot, p) || bot.blockAt(p)?.name === 'cobweb';
function describeStep(bot: Bot, s: Step): string {
  const dig = s.dig.filter(p => inTheWay(bot, p)).map(p => `dig ${bot.blockAt(p)!.name} at ${fmtPos(p)}`);
  const put = s.put.filter(p => p.use || !solid(bot, p)).map(p => p.use ? `open ${bot.blockAt(p)?.name} at ${fmtPos(p)}` : `place a block at ${fmtPos(p)}`);
  return `${fmtPos(bot.entity.position)} → ${fmtPos(stepCell(s))}${[...dig, ...put].map(w => `, ${w}`).join('')}`;
}

// Take the step the walk stopped at by hand: dig what is in the way, place what it needs, then from the middle of the
// cell straight at the middle of the next one. The pathfinder starts a jump from wherever in the cell it stands, and
// under a low ceiling (its own stair tunnels) or beside a corner that jump falls back every time.
async function stepAlong(ctx: ActionContext, step: Step): Promise<boolean> {
  const { bot } = ctx;
  if (!bot.entity.onGround) return false;
  const cell = bot.entity.position.offset(0, 0.01, 0).floored(), to = stepCell(step);
  if (Math.abs(to.x - cell.x) > 1 || Math.abs(to.z - cell.z) > 1 || to.y > cell.y + 1 || to.y < cell.y - 3) return false;
  try {
    const { digBlockAt } = await import('./gather.ts'), { placeAt } = await import('./build.ts');
    for (const p of step.dig) if (inTheWay(bot, p) && !await digBlockAt(ctx, p, { inPlace: true })) return false;
    for (const p of step.put) {
      if (p.use) { await bot.activateBlock(bot.blockAt(p)!); continue; }
      if (solid(bot, p)) continue;
      const item = (bot.pathfinder as any).movements.getScaffoldingItem?.()?.name;
      if (!item || await placeAt(ctx, item, p, true) === 'no_support') return false;
      unmarkBuilt(bot, p);   // a stepping stone, not a build: later walks may dig it
    }
  } catch (err) {
    ctx.check();
    if (!(err instanceof ActionError)) throw err;
    return false;
  }
  if (to.x === cell.x && to.z === cell.z) return step.dig.length + step.put.length > 0;
  const walk = async (x: number, z: number, near: number, ms: number, jump: boolean, there: () => boolean) => {
    const until = Date.now() + ms;
    try {
      while (Date.now() < until) {
        ctx.check();
        const p = bot.entity.position;
        if (Math.hypot(x - p.x, z - p.z) < near && there()) return true;
        await bot.lookAt(new Vec3(x, p.y + 1.62, z), true);
        bot.setControlState('forward', true); bot.setControlState('jump', jump && bot.entity.onGround && Math.floor(p.y + 0.01) < to.y);
        await sleep(25, ctx.signal);
      }
      return false;
    } finally { bot.clearControlStates(); }
  };
  await walk(cell.x + 0.5, cell.z + 0.5, 0.12, 500, false, () => true);
  await sleep(120, ctx.signal);
  return walk(to.x + 0.5, to.z + 0.5, 0.35, 1500, true, () => bot.entity.onGround && Math.floor(bot.entity.position.y + 0.01) === to.y);
}

async function unstick(ctx: ActionContext, goal: any, attempt: number) {
  const { bot } = ctx;
  const me = bot.entity.position.clone();
  const gp = goal?.pos ?? (goal?.x != null ? { x: goal.x, z: goal.z } : goal?.entity?.position);
  const want = gp ? Math.atan2(-(gp.x - me.x), -(gp.z - me.z)) : Math.random() * Math.PI * 2;   // mineflayer yaw
  const dirs = [0, Math.PI / 2, Math.PI, -Math.PI / 2].sort((a, b) => Math.abs(Math.atan2(Math.sin(a - want), Math.cos(a - want))) - Math.abs(Math.atan2(Math.sin(b - want), Math.cos(b - want))));
  const f = me.floored();
  // Try a different side on the second attempt. Only step onto known, solid ground.
  if (attempt) dirs.push(dirs.shift()!);
  for (const yaw of dirs) {
    ctx.check();
    const dx = Math.round(-Math.sin(yaw)), dz = Math.round(-Math.cos(yaw));
    const block = (y: number) => bot.blockAt(f.offset(dx, y, dz));
    const free = (y: number) => /^(air|cave_air|short_grass|tall_grass|fern)$/.test(block(y)?.name ?? '');
    const jump = !free(0);
    const floor = block(jump ? 0 : -1);
    if (!floor || floor.boundingBox !== 'block' || /magma|campfire|cactus|powder_snow/.test(floor.name)) continue;
    if (!free(1) || (jump && (!free(2) || bot.blockAt(f.offset(0, 2, 0))?.boundingBox !== 'empty'))) continue;
    await bot.look(yaw, 0, true);
    ctx.check();
    const end = Date.now() + 700;
    try {
      bot.setControlState('forward', true);
      bot.setControlState('jump', jump);
      while (Date.now() < end && Math.hypot(bot.entity.position.x - me.x, bot.entity.position.z - me.z) < 0.65) {
        await sleep(40);
        ctx.check();
      }
    } finally {
      bot.setControlState('forward', false);
      bot.setControlState('jump', false);
    }
    await sleep(200);
    ctx.check();
    if (bot.entity.position.distanceTo(me) > 0.7) return;
  }
}

async function gotoOnce(ctx: ActionContext, goal: any, opts: RouteOptions = {}): Promise<void> {
  ctx.check();
  const { bot, signal } = ctx;
  const p = (bot as any).pathfinder;
  const stuckMs = opts.stuckMs ?? 15_000;
  const progress = new RouteProgress(bot.entity.position, Date.now());
  let iv: ReturnType<typeof setInterval> | undefined;
  let onAbort: (() => void) | undefined;
  const label = opts.label ?? 'to the goal';
  const halt = () => { try { p.stop(); p.setGoal(null); } catch { /* ignore */ } };
  // motor control in water: with the head under water and air dropping, hold jump to swim up for air
  // (the pathfinder does not surface by itself); runs after the pathfinder's own control updates
  const headUnder = () => { const b = bot.blockAt(bot.entity.position.offset(0, 1.62, 0)); return !!b && (b.name === 'water' || (b.getProperties() as any).waterlogged === true); };
  const swim = () => { if (headUnder() && bot.oxygenLevel < 18) bot.setControlState('jump', true); };
  bot.on('physicsTick', swim);
  // isInWater shrinks the hitbox 0.4 at each end, so it flickers while swimming at the surface:
  // also count water at or just under the feet, and reset only after 2 s on dry ground
  const isWater = (v: Vec3) => { const b = bot.blockAt(v); return !!b && (b.name === 'water' || b.name === 'bubble_column' || (b.getProperties() as any).waterlogged === true); };
  const wet = () => (bot.entity as any).isInWater || isWater(bot.entity.position) || isWater(bot.entity.position.offset(0, -0.6, 0));
  let wetSince = 0, drySince = 0;
  let route: Step[] = [];
  const onRoute = (r: any) => { route = r.path; route.forEach(plan); };
  bot.on('path_update' as any, onRoute);
  // Digging takes as long as the rock is hard, and a search stands still. Placing takes a second: a block that is still
  // not there after a few is a step that fails.
  let builtOrMoved = Date.now(), cell = '';
  const onPlaced = () => { builtOrMoved = Date.now(); };
  bot.on('blockPlaced' as any, onPlaced);
  const working = (now: number) => {
    const at = bot.entity.position.floored().toString();
    if (at !== cell && bot.entity.onGround) { cell = at; builtOrMoved = now; }   // (jumping on the spot is not moving)
    return !!(p.isMining?.() || p.isThinking?.() || (p.isBuilding?.() && now - builtOrMoved < 4000));
  };
  const watch = new Promise<never>((_, reject) => {
    onAbort = () => { halt(); reject(signal.reason); };
    signal.addEventListener('abort', onAbort, { once: true });
    iv = setInterval(() => {
      const pos = bot.entity.position;
      try { opts.onTravel?.(); } catch (error) { reject(error); halt(); return; }
      if (opts.stopAtOpenWater) {
        if (wet()) { wetSince ||= Date.now(); drySince = 0; }
        else if (!drySince) drySince = Date.now();
        else if (Date.now() - drySince > 2000) wetSince = 0;
        if (wetSince && Date.now() - wetSince > 8000) {
          halt();
          reject(new ActionError(`reached open water ${label} at ${fmtPos(pos)} (swimming for 8s)`, 'this direction is an ocean or a lake; go back to land and explore another direction', 'OPEN_WATER'));
          return;
        }
      }
      if (opts.checkDig && p.isMining?.() && bot.targetDigBlock) {
        try {
          const issue = opts.checkDig();
          if (issue) { reject(issue); halt(); return; }
        } catch (error) { reject(error); halt(); return; }
      }
      if (progress.stalled(pos, Date.now(), stuckMs, working(Date.now()))) {
        const step = route[0];
        halt();
        reject(Object.assign(new Stuck(`stuck for ${Math.round(stuckMs / 1000)}s while going ${label} (now at ${fmtPos(bot.entity.position)})${step ? `; the step that fails: ${describeStep(bot, step)}` : ''}`,
          `${step ? 'do that step yourself (dig, place, or walk to the cell after it)' : 'the path may be blocked (water, cliffs, enclosed space); dig through'}, try a nearer intermediate point, or explore another direction`, 'STUCK'), { step }));
      }
    }, 500);
  });
  watch.catch(() => {});
  const noWay = (what: string, hint: string) => {
    const here = bot.entity.position.floored(), at = goal?.pos ?? goal, dy = at?.y == null ? 0 : Math.round(at.y - here.y);
    const target = at?.x != null && at?.z != null ? ` (target ${at.x},${at.y ?? '~'},${at.z}, now ${Math.round(Math.hypot(at.x - here.x, at.z - here.z))}m away horizontally${dy ? ` and ${Math.abs(dy)}m ${dy > 0 ? 'below' : 'above'} it` : ''})` : '';
    return new ActionError(`${what} ${label}${target}; stopped at ${fmtPos(here)}`, hint, 'NO_PATH');
  };
  const go = p.goto(goal).catch((err: any) => {
    if (signal.aborted) throw signal.reason;
    const msg = String(err?.message ?? err);
    if (/no ?path/i.test(msg) || err?.name === 'NoPath') throw noWay('no path',
      `every way was searched and none leads there: ${ownWalls(bot)}${p.movements?.countScaffoldingItems?.() === 0 ? 'the walk has no blocks to climb or bridge with (it uses dirt, netherrack, cobbled_deepslate, andesite, diorite, granite, tuff, and cobblestone from 64 on): get some; or ' : ''}the target may be up a cliff/tree, across water or lava, enclosed, or in unloaded chunks; try a nearer point, dig or build up, or ask the player to come down`);
    if (err?.name === 'Timeout') throw noWay('found no path in the time for a search', 'a walk lays no bridge over a drop of 5 or more, nor over lava: if that is what lies between, build shape=fill lays a row of blocks across, level with the ground under your feet; otherwise go to a point between here and there first, or come from another side');
    throw new ActionError(`movement failed ${label}: ${msg}`);
  });
  try {
    await Promise.race([go, watch]);
    // the pathfinder also ends a walk whose start already counts as the goal: verify we actually arrived
    const arrived = () => typeof goal.isEnd !== 'function' || goal instanceof goals.GoalFollow || goal.isEnd(bot.entity.position.floored()) || goal.isEnd(standsAt(bot));
    // (in the air above the goal: it counts where the player comes down)
    for (let i = 0; i < 30 && !arrived() && !bot.entity.onGround && !(bot.entity as any).isInWater; i++) await sleep(50, signal);
    if (!arrived())
      throw noWay('could not reach the goal', 'the walk ended beside it; try a larger range or a nearby cell');
  } finally {
    bot.removeListener('physicsTick', swim);
    bot.removeListener('path_update' as any, onRoute);
    bot.removeListener('blockPlaced' as any, onPlaced);
    clearInterval(iv);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

// Ascend in short legs so each search can choose its own horizontal route.
// A fixed x/z target far overhead encourages building a tall, exposed pillar.
export function ascentMovements(original: Movements, startY: number): Movements {
  const climb: Movements = Object.create(original);
  climb.allow1by1towers = false;
  climb.allowParkour = false;
  climb.infiniteLiquidDropdownDistance = false;
  climb.maxDropDown = Math.min(original.maxDropDown, 3);
  // A per-step drop limit alone still allows a series of drops into a cave.
  const minY = startY - 3;
  climb.getNeighbors = function (node) {
    return original.getNeighbors.call(this, node).filter(next => next.y >= minY);
  };
  return climb;
}

function dryOutdoorCell(bot: Bot, p: Vec3): boolean {
  const feet = bot.blockAt(p), head = bot.blockAt(p.offset(0, 1, 0)), floor = bot.blockAt(p.offset(0, -1, 0));
  return !!(floor?.boundingBox === 'block' && head?.skyLight === 15 &&
    feet?.boundingBox === 'empty' && head.boundingBox === 'empty' &&
    // Light data can still report 15 inside a newly built or reloaded shelter.
    bot.blockAt(p.offset(0, 2, 0))?.boundingBox === 'empty' &&
    ![feet, head, floor].some(b => /water|lava|fire|campfire|magma|cactus|powder_snow/.test(b.name)));
}

export function openGround(bot: Bot): boolean {
  return bot.entity.onGround && dryOutdoorCell(bot, bot.entity.position.floored()) && !enclosureHint(bot);
}

// Sample around the waterline, including banks beyond the short vertical exit search.
export function nearestBank(bot: Bot): Vec3 | undefined {
  const start = bot.entity.position.floored();
  let best: Vec3 | undefined;
  for (let r = 4; r <= 64; r += 4) {
    if (best && best.distanceTo(start) < r) break;
    for (let offset = -r; offset < r; offset += 4) {
      for (const [dx, dz] of [[r, offset], [-r, -offset], [offset, -r], [-offset, r]]) {
        for (let dy = 0; dy <= 4; dy++) {
          const p = start.offset(dx, dy, dz);
          if (best && p.distanceTo(start) >= best.distanceTo(start)) continue;
          if (bot.blockAt(p.offset(0, -1, 0))?.boundingBox === 'block' && dryOutdoorCell(bot, p)) best = p;
        }
      }
    }
  }
  return best;
}

// Under a lake or an overhang a vertical route may end short of the next
// elevation. Sample nearby columns and give A* several possible exits.
export function daylightExits(bot: Bot): Vec3[] {
  const start = bot.entity.position.floored();
  const exits: Vec3[] = [];
  for (const r of [0, 4, 8, 12, 16, 20]) {
    for (const [dx, dz] of Object.values(DIRS)) {
      for (let dy = -2; dy <= 22; dy++) {
        const p = start.offset(dx * r, dy, dz * r);
        if (bot.blockAt(p)?.skyLight !== 15 || !dryOutdoorCell(bot, p)) continue;
        exits.push(p);
        break;
      }
      if (!r || exits.length >= 8) break;
    }
    if (exits.length >= 8) break;
  }
  return exits;
}

// Sand and gravel can seal an otherwise reachable exit. Work from the
// neighboring column and let all falling blocks land before entering it.
export function looseRoof(bot: Bot, base: Vec3, moves: Movements) {
  if (!moves.canDig || bot.blockAt(base.offset(0, -1, 0))?.boundingBox !== 'block') return 0;
  let loose = false;
  for (let y = 0; y <= 8; y++) {
    const p = base.offset(0, y, 0);
    const b = bot.blockAt(p);
    if (!b) return 0;
    if (loose && dryOutdoorCell(bot, p)) return y;
    if (/^(air|cave_air)$/.test(b.name) && !loose && y < 2) continue;
    if (moves.blocksCantBreak.has(b.type) || isBuilt(bot, p)) return 0;
    if (/^(sand|red_sand|gravel)$/.test(b.name)) loose = true;
    else if (loose || y >= 3 || !/^(air|cave_air|stone|sandstone|red_sandstone|dirt)$/.test(b.name)) return 0;
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const side = bot.blockAt(p.offset(dx, 0, dz));
      if (!side || /water|lava|bubble_column/.test(side.name) || side.getProperties().waterlogged) return 0;
    }
  }
  return 0;
}

async function clearLooseExit(ctx: ActionContext, climb: Movements) {
  const { bot } = ctx;
  // An empty path may resolve goto() while its goal is still installed.
  // Clear it before block updates can re-trigger movement during a manual dig.
  bot.pathfinder.setGoal(null);
  await bot.waitForTicks(3);
  ctx.check();
  const start = bot.entity.position.floored();
  // a straight pillar may also use falling blocks (each lands on the one below) and sandstone, which a desert escape has at hand
  const blocks = bot.inventory.items().filter(i => climb.scafoldingBlocks.includes(i.type) || /^(sand|red_sand|gravel|sandstone|red_sandstone)$/.test(i.name));
  const supply = blocks.reduce((n, i) => n + i.count, 0);
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const base = start.offset(dx, 0, dz);
    const height = looseRoof(bot, base, climb);
    if (!height || height > supply) continue;
    const { digBlockAt, mayDig } = await import('./gather.ts');
    ctx.progress(`clearing loose blocks from the side at ${fmtPos(base)}`);
    for (let n = 0; n < height; n++) {
      ctx.check();
      const target = [1, 2, 0].map(y => bot.blockAt(base.offset(0, y, 0)))
        .find(b => b?.boundingBox === 'block');
      if (!target || target.boundingBox !== 'block') break;
      if (!bot.entity.position.floored().equals(start) ||
          !mayDig(bot, target.position) || isBuilt(bot, target.position) ||
          !/^(sand|gravel|red_sand|stone|sandstone|red_sandstone|dirt)$/.test(target.name)) return false;
      // escaping: a block that drops nothing by hand (sandstone, stone) is still worth digging
      if (!await digBlockAt(ctx, target.position, { stationary: true, byHand: { count: 0 } })) return false;
      await sleep(900, ctx.signal);
    }
    ctx.check();
    for (let i = 0; i <= height; i++) {
      if (!/^(air|cave_air)$/.test(bot.blockAt(base.offset(0, i, 0))?.name ?? '')) return false;
    }
    if (bot.blockAt(base.offset(0, height, 0))?.skyLight !== 15) return false;
    const pf = bot.pathfinder;
    await gotoGoal(ctx, new goals.GoalBlock(base.x, base.y, base.z), { label: 'into the cleared space' });
    ctx.check();
    const lift: Movements = Object.create(climb);
    lift.allow1by1towers = true;
    lift.canDig = false;
    lift.scafoldingBlocks = [...new Set(blocks.map(i => i.type))];
    pf.setMovements(lift);
    try {
      await gotoGoal(ctx, new goals.GoalBlock(base.x, base.y + height, base.z), { label: 'up the cleared shaft' });
    } finally { if (pf.movements === lift) pf.setMovements(climb); }
    return true;
  }
  return false;
}

// Give the client a chance to replace a tool, without preventing a deliberate
// retry by hand when crafting is impractical or the user wants to save materials.
const lastToolAdvice = new WeakMap<Bot, number>();
export function watchDigging(bot: Bot, craftable: (item: string) => boolean) {
  const targets = new Set<string>();
  const checked = new Set<string>();
  return () => {
    const block = bot.targetDigBlock;
    if (!block?.harvestTools || Date.now() - (lastToolAdvice.get(bot) ?? -Infinity) < 180000) return;
    const ids = Object.keys(block.harvestTools).map(Number);
    if (bot.inventory.items().some(i => ids.includes(i.type))) return;
    targets.add(block.position.toString());
    if (targets.size < 2 || checked.has(block.name)) return;
    checked.add(block.name);
    const tools = ids.map(id => bot.registry.items[id]?.name).filter(Boolean);
    const preferred = ['stone_', 'wooden_', 'iron_'];
    const rank = (name: string) => {
      const i = preferred.findIndex(prefix => name.startsWith(prefix));
      return i < 0 ? preferred.length : i;
    };
    const tool = tools.sort((a, b) => rank(a) - rank(b)).find(craftable);
    if (!tool) return;
    lastToolAdvice.set(bot, Date.now());
    return new ActionError(`repeated slow digging through ${block.name} without a suitable tool`,
      `Materials available for ${tool}. Consider crafting it before continuing. Retrying by hand is possible.`, 'MISSING_TOOL');
  };
}

async function climbToSurface(ctx: ActionContext) {
  const { bot } = ctx;
  if (String(bot.game.dimension).replace('minecraft:', '') !== 'overworld')
    throw new ActionError('daylight navigation requires the overworld');
  const pf = bot.pathfinder;
  const original = pf.movements;
  const { planCraft } = await import('./craft.ts');
  ctx.check();
  const checkDig = watchDigging(bot, item => planCraft(bot, item, 1).missing.size === 0);
  const climb = ascentMovements(original, bot.entity.position.floored().y);
  pf.setMovements(climb);
  try {
    if ((bot.entity as any).isInWater) {
      await surface(ctx);
      ctx.check();
      if (!headUnderWater(bot)) {
        const bank = nearestBank(bot);
        if (bank) {
          ctx.progress(`heading to dry ground near ${fmtPos(bank)}`);
          if (bot.entity.position.distanceTo(bank) > 8)
            await gotoGoal(ctx, new goals.GoalNearXZ(bank.x, bank.z, 5), { label: 'toward shore', checkDig });
          if ((bot.entity as any).isInWater) await toShore(ctx, bank);
        }
      }
    }
    for (let leg = 0; leg < 24; leg++) {
      ctx.check();
      if (openGround(bot)) return `reached open ground at ${fmtPos(bot.entity.position)}`;
      const y = bot.entity.position.floored().y;
      const goal = new goals.GoalY(y + 6);
      // Stop on reaching daylight, including terrain lower than the next leg.
      const reached = goal.isEnd.bind(goal);
      goal.isEnd = (node: Vec3) => reached(node) || (node.y >= y && dryOutdoorCell(bot, new Vec3(node.x, node.y, node.z)));
      ctx.progress(`seeking open ground from Y=${y}, leg ${leg + 1}`);
      try {
        await gotoGoal(ctx, goal, { label: 'toward daylight', checkDig });
      } catch (err) {
        ctx.check();
        if (!(err instanceof ActionError) || err.code !== 'NO_PATH') throw err;
        if (original.allow1by1towers && await clearLooseExit(ctx, climb)) continue;
        const exits = daylightExits(bot);
        if (!exits.length) throw err;
        ctx.progress(`trying ${exits.length} nearby daylight exits`);
        const alternatives = exits.map(p => new goals.GoalBlock(p.x, p.y, p.z));
        try { await gotoGoal(ctx, new goals.GoalCompositeAny(alternatives), { label: 'to dry ground', checkDig }); }
        catch (fallback) {
          ctx.check();
          if (!(fallback instanceof ActionError) || fallback.code !== 'NO_PATH' ||
              !original.allow1by1towers || !await clearLooseExit(ctx, climb)) throw fallback;
        }
      }
      await bot.waitForTicks(2);
      if (bot.entity.position.floored().y <= y && !openGround(bot)) break;
    }
    if (openGround(bot)) return `reached open ground at ${fmtPos(bot.entity.position)}`;
    throw new ActionError(`no open ground reached at ${fmtPos(bot.entity.position)}`, 'check the surrounding terrain and try another route', 'NO_PATH');
  } catch (err) {
    if (err instanceof ActionError && (err.code === 'NO_PATH' || err.code === 'STUCK')) {
      if ((bot.entity as any).isInWater) {
        err.hint = 'Still in water. Navigate horizontally toward a known bank using x,z without y. A block below the waterline may be on the bottom.';
      } else if (climb.canDig && !bot.inventory.items().some(i => i.name.endsWith('_pickaxe'))) {
        err.hint = 'No pickaxe in inventory. If rock blocks the route, check replacement materials with craft(dry_run=true) before retrying.';
      }
    }
    throw err;
  } finally {
    if (pf.movements === climb) pf.setMovements(original);
  }
}

// Stand in a passable portal cell and let the server perform the transfer.
// Search all nearby entrances, including ones above/below the current level.
export async function enterPortal(ctx: ActionContext, args: { block: string }) {
  const { bot } = ctx;
  const name = args.block;
  if (!['nether_portal', 'end_portal'].includes(name))
    throw new ActionError('specify an active portal block');
  const type = bot.registry.blocksByName[name]?.id;
  if (type == null) throw new ActionError(`unknown block ${name}`);
  const from = bot.game.dimension;
  const cells = bot.findBlocks({ matching: type, maxDistance: 48, count: 128 })
    .filter(p => name !== 'nether_portal' || bot.blockAt(p.offset(0, -1, 0))?.boundingBox === 'block');
  if (!cells.length) throw new ActionError(`no active ${name} entrance within 48 blocks`, 'check the portal and move closer', 'NO_PATH');
  ctx.progress(`entering ${name} from ${from}`);
  const target = new goals.GoalCompositeAny(cells.map(p => new goals.GoalBlock(p.x, p.y, p.z)));
  // A portal sends away only someone who walks in: standing in it since arriving does nothing.
  const here = bot.entity.position.floored();
  if (bot.blockAt(here)?.name === name) {
    ctx.progress(`stepping out of the ${name} to enter it again`);
    await gotoGoal(ctx, new goals.GoalInvert(new goals.GoalNear(here.x, here.y, here.z, 2)), { label: `out of ${name}` });
    await sleep(500, ctx.signal);
  }
  // A portal cell with nothing under it (an end portal over its pit) is no place to stand, so no path ends in it:
  // one that is a step away is walked straight into.
  // (A nether portal has a sill and can be walked to; straight on through it may be a cliff.)
  const walkIn = async () => {
    if (name === 'nether_portal') return false;
    const me = bot.entity.position;
    const near = cells.map(p => p.offset(0.5, 0, 0.5)).filter(p => Math.abs(p.y - me.y) <= 2)
      .sort((a, b) => Math.hypot(a.x - me.x, a.z - me.z) - Math.hypot(b.x - me.x, b.z - me.z))[0];
    if (!near || Math.hypot(near.x - me.x, near.z - me.z) > 3) return false;
    ctx.progress(`walking straight into the ${name}`);
    await bot.lookAt(new Vec3(near.x, me.y + 1.62, near.z), true);
    bot.setControlState('forward', true); bot.setControlState('jump', true);
    try {
      const until = Date.now() + 3000;
      while (Date.now() < until && bot.game.dimension === from) {
        if (bot.blockAt(bot.entity.position)?.name === name) { bot.setControlState('forward', false); bot.setControlState('jump', false); }
        await sleep(50, ctx.signal);
      }
    } finally { bot.setControlState('forward', false); bot.setControlState('jump', false); }
    return bot.game.dimension !== from;
  };
  // (its edge is a place to stand: a frame, a block beside it)
  const stands = (p: Vec3) => bot.blockAt(p.offset(0, -1, 0))?.boundingBox === 'block' && [0, 1].every(y => bot.blockAt(p.offset(0, y, 0))?.boundingBox === 'empty');
  const edge = name === 'nether_portal' ? [] : cells.flatMap(p => [[1, 0], [-1, 0], [0, 1], [0, -1]].flatMap(([x, z]) => [p.offset(x, 0, z), p.offset(x, 1, z)])).filter(stands);
  const atEdge = async () => {
    if (!edge.length) return false;
    await gotoGoal(ctx, new goals.GoalCompositeAny(edge.map(p => new goals.GoalBlock(p.x, p.y, p.z))), { label: `to the edge of the ${name}` }).catch(() => ctx.check());   // (it may have fallen in on the way)
    return bot.game.dimension !== from || walkIn();
  };
  if (!(await walkIn()) && !(await atEdge())) {
    const usual = bot.pathfinder.movements;
    const through: Movements = Object.create(usual);       // other walks keep out of portals
    through.blocksToAvoid = new Set([...usual.blocksToAvoid].filter(id => id !== type));
    bot.pathfinder.setMovements(through);
    try {
      const far = () => Math.min(...cells.map(p => p.distanceTo(bot.entity.position)));
      await gotoGoal(ctx, target, { label: `into ${name}`, onTravel: () => ctx.progress(far() > 4 ? `walking to the ${name}, ${Math.round(far())}m` : `entering ${name} from ${from}`) });
    } catch (err) {
      ctx.check();
      if (bot.game.dimension === from && !(await walkIn())) throw err;
    } finally { if (bot.pathfinder.movements === through) bot.pathfinder.setMovements(usual); }
  }
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    ctx.check();
    if (bot.game.dimension !== from && bot.entity?.position && bot.blockAt(bot.entity.position)) {
      return `travelled from ${from} to ${bot.game.dimension} at ${fmtPos(bot.entity.position)}`;
    }
    await sleep(100, ctx.signal);
  }
  throw new ActionError('portal transfer not confirmed', 'check your dimension, position and portal cooldown before retrying', 'TIMEOUT');
}

// What a walk would do, without a step taken: how long, how much it digs and places, its deepest drop, the lava it passes.
async function routePreview(ctx: ActionContext, goal: any): Promise<string> {
  const { bot } = ctx, pf = bot.pathfinder as any;
  let r: any;
  // (in slices, so that the game goes on meanwhile)
  for ({ result: r } of pf.getPathFromTo(pf.movements, bot.entity.position, goal, { timeout: 8000 })) if (r.status === 'partial') await sleep(10, ctx.signal);
  const path = r.path as any[];
  if (!path.length) return `no route (${r.status})`;
  let drop = 0, dropAt = '', digs = 0, places = 0, last = bot.entity.position.y, low = last, high = last;
  const lava = new Set<string>(), dug = new Map<string, number>();
  for (const n of path) {
    digs += n.toBreak?.length ?? 0; places += n.toPlace?.length ?? 0;
    for (const b of n.toBreak ?? []) { const name = bot.blockAt(new Vec3(b.x, b.y, b.z))?.name ?? '?'; dug.set(name, (dug.get(name) ?? 0) + 1); }
    if (last - n.y > drop) { drop = last - n.y; dropAt = fmtPos(new Vec3(n.x, n.y, n.z)); }
    last = n.y; low = Math.min(low, n.y); high = Math.max(high, n.y);
    for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (let dy = -2; dy <= 1; dy++) {
      const q = new Vec3(Math.floor(n.x) + dx, Math.floor(n.y) + dy, Math.floor(n.z) + dz);
      if (lava.size < 3 && bot.blockAt(q)?.name === 'lava') lava.add(fmtPos(q));
    }
  }
  const end = path[path.length - 1], via = [0.25, 0.5, 0.75].map(k => path[Math.floor(path.length * k)]).map(n => fmtPos(new Vec3(n.x, n.y, n.z).floored())).join(' ');
  return `route ${r.status === 'success' ? 'found' : `only partly known (${r.status}), as far as ${fmtPos(new Vec3(end.x, end.y, end.z).floored())}`}: ${path.length} steps via ${via}; y ${Math.floor(low)}..${Math.floor(high)}; digs ${digs}${dug.size ? ` (${[...dug].map(([k, v]) => `${k}×${v}`).join(', ')})` : ''}, places ${places}; deepest drop ${Math.round(drop)}${drop >= 3 ? ` at ${dropAt}` : ''}; lava within 2 blocks of it: ${[...lava].join(' ') || 'none'}`;
}

// metres of ground overhead (overworld)
function depth(bot: Bot): number {
  const p = bot.entity.position.floored();
  if (!String(bot.game?.dimension).endsWith('overworld') || bot.blockAt(p.offset(0, 1, 0))?.skyLight) return 0;
  for (let y = 200; y > p.y + 1; y--) { const b = bot.blockAt(new Vec3(p.x, y, p.z)); if (b?.boundingBox === 'block' && !/_leaves$|_log$/.test(b.name)) return y + 1 - p.y; }
  return 0;
}

type GoTo = { x?: number; y?: number; z?: number; player?: string; place?: string; block?: string; surface?: boolean; range?: number; dry_run?: boolean };
export async function goTo(ctx: ActionContext, args: GoTo): Promise<string> {
  try { return await walk(ctx, args) + walkCost(ctx); }
  catch (err) { if (err instanceof ActionError) err.message += walkCost(ctx); throw err; }
}

async function walk(ctx: ActionContext, args: GoTo): Promise<string> {
  const { bot } = ctx;
  if (args.surface) {
    if ([args.y, args.player, args.place, args.block].some(v => v != null) || (args.x == null) !== (args.z == null))
      throw new ActionError('surface goes with x and z, or alone');
    const enclosure = enclosureHint(bot);
    const here = bot.entity.position.floored();
    if (enclosure && (dryOutdoorCell(bot, here) || isBuilt(bot, here.offset(0, 2, 0))))
      throw new ActionError('enclosed on all sides', enclosure, 'NO_PATH');
    const up = await climbToSurface(ctx);
    if (args.x == null) return up;
  }
  const range = args.range ?? 1;
  if (!Number.isSafeInteger(range) || range < 0) throw new ActionError('range must be a nonnegative integer');
  if (args.player) {
    let e = bot.players[args.player]?.entity;
    if (!e) {
      // out of sight: walk to where they were last in view, which usually brings them back into view
      const last: Vec3 | undefined = (bot as any).playersSeen?.get(args.player);
      if (!last) throw new ActionError(`player ${args.player} is not in view`, 'ask them for coordinates');
      ctx.progress(`walking to where ${args.player} was last seen ${fmtPos(last)}`);
      await gotoGoal(ctx, new goals.GoalNear(last.x, last.y, last.z, 3), { label: `to where ${args.player} was last seen` });
      e = bot.players[args.player]?.entity;
      if (!e) return `arrived at ${fmtPos(bot.entity.position)}, where ${args.player} was last seen, but they are not in view here; ask them for coordinates`;
    }
    ctx.progress(`walking to ${args.player}`);
    try {
      await gotoGoal(ctx, new goals.GoalNear(e.position.x, e.position.y, e.position.z, Math.max(range, 2)), { label: `to ${args.player}` });
    } catch (err) {
      // say how far the player still is: beyond 32 m the observation no longer lists them
      if (err instanceof ActionError) {
        const dy = Math.round(e.position.y - bot.entity.position.y);
        err.message += `; ${args.player} is still ${Math.round(e.position.distanceTo(bot.entity.position))}m away${Math.abs(dy) >= 2 ? `, ${Math.abs(dy)}m ${dy > 0 ? 'above' : 'below'}` : ''} at ${fmtPos(e.position)}`;
      }
      throw err;
    }
    return `reached ${args.player} at ${fmtPos(bot.entity.position)}`;
  }
  if (args.place) {
    const here = Object.entries(ctx.memory.data.places).filter(([, p]) => p.server === ctx.body.server), p = here.find(([k]) => k === args.place)?.[1];
    if (!p) throw new ActionError(`no remembered place named "${args.place}"`, `known places: ${here.map(([k]) => k).join(', ') || 'none'} (bed: where you last slept, storage: the chest you last used)`);
    const dim = String(bot.game.dimension).replace('minecraft:', '');
    if (p.dim !== dim)
      throw new ActionError(`${args.place} is in ${p.dim}, currently in ${dim}`, 'change dimensions before travelling to that place', 'NO_PATH');
    args = { ...args, x: p.x, y: p.y, z: p.z };
  }
  if (args.block) {
    const groups = scanBlocks(bot, 128, n => n === args.block || (args.block === 'bed' && n.endsWith('_bed')));
    if (!groups.length) throw new ActionError(`no ${args.block} within 128 blocks`, 'use explore or find to search further');
    const t = groups[0].nearest;
    if (args.range === 0 && bot.blockAt(t)?.name === 'lava')
      throw new ActionError('cannot stand in lava', 'choose dry ground beside the pool', 'NO_PATH');
    if (range === 0 && bot.blockAt(t)?.boundingBox === 'block')
      throw new ActionError(`cannot stand inside solid ${args.block}`, 'use a positive range to approach a solid block', 'NO_PATH');
    ctx.progress(`walking to ${args.block} at ${fmtPos(t)}`);
    await gotoGoal(ctx, new goals.GoalNear(t.x, t.y, t.z, args.range ?? 2), { label: `to ${args.block}` });
    return `reached ${args.block} at ${fmtPos(t)}`;
  }
  if (args.x == null || args.z == null) throw new ActionError('go_to needs x,z (and optionally y), a player, a place or a block');
  if (args.y != null && range === 0 && [0, 1].some(dy => bot.blockAt(new Vec3(args.x!, args.y! + dy, args.z!))?.name === 'lava'))
    throw new ActionError('exact destination contains lava', 'choose dry ground beside the pool', 'NO_PATH');
  const dist = Math.hypot(args.x - bot.entity.position.x, args.z - bot.entity.position.z, args.y == null ? 0 : args.y - bot.entity.position.y);
  ctx.progress(`walking to (${args.x},${args.y ?? '?'},${args.z}), ${Math.round(dist)}m`);
  const goal = args.y == null ? new goals.GoalNearXZ(args.x, args.z, range) : new goals.GoalNear(args.x, args.y, args.z, range);
  if (args.dry_run) {
    (bot as any).routeFloor = Math.min(bot.entity.position.y, args.y ?? Infinity) - 6;
    try { return await routePreview(ctx, goal); } finally { (bot as any).routeFloor = undefined; }
  }
  const left = () => { const p = bot.entity.position; return Math.round(Math.hypot(args.x! - p.x, args.z! - p.z, args.y == null ? 0 : args.y - p.y)); };
  const onTravel = () => ctx.progress(`walking to (${args.x},${args.y ?? '?'},${args.z}), ${left()}m left of ${Math.round(dist)}m${walkCost(ctx)}`);
  try { await gotoGoal(ctx, goal, { label: `to (${args.x},${args.y ?? '~'},${args.z})`, onTravel }); }
  catch (err) {
    // (asked for no distance: beside a cell that something stands in is as near as it gets)
    const off = args.y == null ? 9 : bot.entity.position.distanceTo(new Vec3(args.x + 0.5, args.y, args.z + 0.5));
    if (ctx.signal.aborted || !(err instanceof ActionError) || args.range != null || off > 2.3) throw err;
    return `arrived at ${fmtPos(bot.entity.position)}, beside (${args.x},${args.y},${args.z}): that cell itself cannot be stood in or reached (${bot.blockAt(new Vec3(args.x, args.y!, args.z))?.name})`;
  }
  const deep = args.y == null ? depth(bot) : 0;
  return `arrived at ${fmtPos(bot.entity.position)}${deep >= 6 ? `, ${deep}m under the ground there (with surface=true a walk to x,z ends on top)` : ''}`;
}

const DIRS: Record<string, [number, number]> = { N: [0, -1], NE: [1, -1], E: [1, 0], SE: [1, 1], S: [0, 1], SW: [-1, 1], W: [-1, 0], NW: [-1, -1] };
const visited = new WeakMap<Bot, Set<string>>();

export function markVisited(bot: Bot) {
  let s = visited.get(bot);
  if (!s) visited.set(bot, (s = new Set()));
  const p = bot.entity.position;
  s.add(`${bot.game?.dimension}:${Math.floor(p.x / 32)},${Math.floor(p.z / 32)}`);
}

function pickDirection(bot: Bot, distance: number): string {
  const s = visited.get(bot) ?? new Set();
  const p = bot.entity.position;
  let best = 'N', bestScore = -Infinity;
  for (const [name, [dx, dz]] of Object.entries(DIRS)) {
    const n = Math.hypot(dx, dz);
    const tx = p.x + (dx / n) * distance, tz = p.z + (dz / n) * distance;
    const key = `${bot.game?.dimension}:${Math.floor(tx / 32)},${Math.floor(tz / 32)}`;
    const score = (s.has(key) ? 0 : 10) + Math.random() * 3;
    if (score > bestScore) { bestScore = score; best = name; }
  }
  return best;
}

export async function explore(ctx: ActionContext, args: { direction?: string; distance?: number }): Promise<string> {
  const { bot } = ctx;
  markVisited(bot);
  const distance = Math.min(Math.max(args.distance ?? 48, 16), 160);
  const dir = (args.direction ?? '').toUpperCase() in DIRS ? args.direction!.toUpperCase() : pickDirection(bot, distance);
  const [dx, dz] = DIRS[dir];
  const n = Math.hypot(dx, dz);
  const start = bot.entity.position.clone();
  const tx = Math.round(start.x + (dx / n) * distance), tz = Math.round(start.z + (dz / n) * distance);
  const before = new Set(scanBlocks(bot, 48).map(g => g.name));
  const route = routeSightings(bot, before);
  ctx.progress(`exploring ${dir} toward (${tx},${tz})`);
  try {
    await gotoGoal(ctx, new goals.GoalNearXZ(tx, tz, 3), { label: `exploring ${dir}`, stopAtOpenWater: true, onTravel: route.sample });
  } catch (err: any) {
    if (err instanceof ActionError && err.code === 'OPEN_WATER') {
      // step back to the shore we came from, and report the water as the result
      await gotoGoal(ctx, new goals.GoalNear(start.x, start.y, start.z, 3), { label: 'back to land', stopAtOpenWater: false, stuckMs: 20_000 }).catch(() => {});
      throw new ActionError(`${dir} is open water (ocean or lake); went back to ${fmtPos(bot.entity.position)}`,
        'explore in another direction, or swim across in daylight with go_to x,z when land lies beyond', 'OPEN_WATER');
    }
    if (ctx.signal.aborted || bot.entity.position.distanceTo(start) < 8) {
      if (err instanceof ActionError && err.code === 'NO_PATH') err.hint = enclosureHint(bot) ?? err.hint;
      throw err;
    }
    // partial progress is still useful exploration
  }
  markVisited(bot);
  const groups = scanBlocks(bot, 48);
  const passed = route.passed(groups);
  const fresh = groups.filter(g => !before.has(g.name)).slice(0, 8).map(g => `${g.name}×${g.count} ${Math.round(g.dist)}m ${dirTo(bot, g.nearest)}`);
  return `explored ${dir} ${Math.round(bot.entity.position.distanceTo(start))}m, now at ${fmtPos(bot.entity.position)}` +
    (fresh.length ? `; newly in range: ${fresh.join(', ')}` : '; nothing new in range') +
    (passed ? `; passed along route: ${passed}` : '');
}

export async function follow(ctx: ActionContext, args: { player: string; distance?: number; seconds?: number }): Promise<string> {
  const { bot } = ctx;
  const e = bot.players[args.player]?.entity;
  if (!e) throw new ActionError(`player ${args.player} is not in view`);
  const seconds = Math.min(args.seconds ?? 120, 600);
  ctx.progress(`following ${args.player}`);
  (bot as any).pathfinder.setGoal(new goals.GoalFollow(e, args.distance ?? 3), true);
  const end = Date.now() + seconds * 1000;
  const approach = new ApproachProgress();
  while (Date.now() < end) {
    ctx.check();
    if (!bot.players[args.player]?.entity) throw new ActionError(`lost sight of ${args.player}`);
    if (approach.stalled(e.position.distanceTo(bot.entity.position), (args.distance ?? 3) + 1, Date.now()))
      throw new ActionError(`no progress following ${args.player} for 20s`, 'check for obstacles or ask the player to wait', 'STUCK');
    await sleep(250, ctx.signal);
  }
  return `followed ${args.player} for ${seconds}s`;
}

// The nearest place within a short walk that none of these can see (against what shoots, a wall between is worth
// more than some metres of open ground). Breadth first over the cells one can walk to, without digging.
export const SHOOTER = /^(blaze|ghast|skeleton|stray|bogged|pillager|witch|breeze|shulker)$/;
function coverFrom(bot: Bot, shooters: Bot['entity'][], steps = 14): Vec3 | null {
  const solid = (v: Vec3) => bot.blockAt(v)?.boundingBox === 'block';
  const free = (v: Vec3) => { const b = bot.blockAt(v); return !!b && b.boundingBox === 'empty' && !/water|lava|fire/.test(b.name); };
  const seen = (eye: Vec3, to: Vec3) => {
    const d = to.minus(eye), n = Math.ceil(d.norm() * 3);
    for (let i = 1; i < n; i++) if (solid(eye.plus(d.scaled(i / n)).floored())) return false;
    return true;
  };
  const eyes = shooters.map(e => e.position.offset(0, (e.height ?? 1.8) * 0.85, 0));
  const start = bot.entity.position.offset(0, 0.01, 0).floored();
  const known = new Set([start.toString()]);
  let edge = [start];
  for (let step = 0; step <= steps; step++) {
    const next: Vec3[] = [];
    for (const c of edge) {
      if (!eyes.some(e => seen(e, c.offset(0.5, 1.6, 0.5)) || seen(e, c.offset(0.5, 0.4, 0.5)))) return c;
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (const dy of [0, 1, -1, -2, -3]) {
        const v = c.offset(dx, dy, dz);
        if (known.has(v.toString()) || !free(v) || !free(v.offset(0, 1, 0)) || !solid(v.offset(0, -1, 0))) continue;
        if (dy === 1 ? !free(c.offset(0, 2, 0)) : [...Array(-dy).keys()].some(i => !free(v.offset(0, i + 2, 0)))) continue;
        known.add(v.toString()); next.push(v);
      }
    }
    edge = next.slice(0, 40);
  }
  return null;
}

// the ground a fight or a flight keeps to: not more than four levels below where it began
export async function onOwnGround<T>(bot: Bot, run: () => Promise<T>): Promise<T> {
  const b = bot as any, outer = b.fightFloor;
  const floor = outer ?? Math.floor(bot.entity.position.y) - 4;
  b.fightFloor = floor;
  // (an interrupted action comes to its end after the next one has begun: only what is still its own is undone)
  try { return await run(); } finally { if (outer === undefined && b.fightFloor === floor) b.fightFloor = undefined; }
}

// Whoever is being hurt does not stand still for the best route: half a search leads most of the way out already.
const FLIGHT = 500;
export async function moveAway(ctx: ActionContext, args: { from?: string; distance?: number }): Promise<string> {
  const b = ctx.bot as any, cloud = args.from === 'area_effect_cloud';
  // (out of a harmful cloud any way is a good one: through one's own walls, and down from the pillar one stands on)
  const cannot: Set<number> | undefined = b.usualMovements?.blocksCantBreak, lifted: number[] = cloud && cannot ? b.bannedByProtection ?? [] : [];
  if (cloud) b.throughOwnWalls = true;
  for (const id of lifted) cannot!.delete(id);
  try {
    return await onOwnGround(ctx.bot, () => away(ctx, args)).catch(err => {
      if (ctx.signal.aborted || err?.code !== 'NO_PATH' || !cloud) throw err;
      return away(ctx, args);
    });
  } finally { if (cloud) b.throughOwnWalls = false; for (const id of lifted) cannot!.add(id); }
}

// Any place outside of every harmful cloud about, with a little room for it to grow.
class GoalOutOfClouds extends goals.Goal {
  private all: ReturnType<typeof clouds>;
  constructor(bot: Bot) { super(); this.all = clouds(bot); }
  heuristic() { return 0; }
  isEnd(n: Vec3) { return this.all.every(c => cloudEdge(c, { x: n.x + 0.5, y: n.y, z: n.z + 0.5 }) >= 1.2); }
  hasChanged() { return false; }
}

async function away(ctx: ActionContext, args: { from?: string; distance?: number }): Promise<string> {
  const { bot } = ctx;
  const me = bot.entity.position.clone();
  // Out of a cloud the nearest place outside of it is the right one, aside or two blocks up: each second in it costs
  // 3-6 health, and a point some way off may lie down a tower or behind rock.
  if (args.from === 'area_effect_cloud' && clouds(bot).length) {
    ctx.progress('getting out of the harmful cloud');
    // (on foot where that is possible, it is the surest; then straight up; and only then with a way to be dug or built)
    const out = () => (clouds(bot)[0]?.edge ?? 9) >= 1;
    const go = () => gotoGoal(ctx, new GoalOutOfClouds(bot), { label: 'out of the cloud', stuckMs: 2500, thinkMs: FLIGHT });
    const failed = (e: any) => { if (ctx.signal.aborted || !(e instanceof ActionError)) throw e; };
    const usual = walkOnly(bot);
    try { await go(); } catch (e) { failed(e); } finally { usual(); }
    if (!out() && [2, 3].every(y => bot.blockAt(standsAt(bot).offset(0, y, 0))?.boundingBox === 'empty')) await (await import('./life.ts')).getUp(ctx, 2, SPARE, 'getting up out of the cloud');
    if (!out()) await go();
    const c = clouds(bot)[0];
    return `out of the harmful cloud: moved ${me.distanceTo(bot.entity.position).toFixed(0)}m to ${fmtPos(bot.entity.position)}${c ? `, its edge ${c.edge.toFixed(1)}m away (it may grow)` : ''}`;
  }
  const threats = Object.values(bot.entities).filter(e => e !== bot.entity && e.position.distanceTo(me) < (SHOOTER.test(e.name ?? '') ? 48 : 24) &&
    (args.from ? (e.name === args.from || e.username === args.from) : isHostile(e)));
  const distance = Math.min(args.distance ?? 16, 64);
  const nearest = [...threats].sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me));
  // cover is the answer to a shooter that sees the player; it stops nothing that stands at arm's length
  const eye = me.offset(0, 1.62, 0);
  const sees = (e: any) => { const v = e.position.offset(0, (e.height ?? 1.8) * 0.5, 0).minus(eye), n = v.norm(); return n < 0.1 || !bot.world.raycast(eye, v.scaled(1 / n), n); };
  // (from several that shoot also when one of them is that near, and from every kind of them)
  const archers = Object.values(bot.entities).filter(e => SHOOTER.test(e.name ?? '') && e.isValid !== false && e.position.distanceTo(me) < 48).sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me));
  const shut = archers.some(sees) && !threats.some(e => !SHOOTER.test(e.name ?? '') && e.position.distanceTo(me) < 4) ? (await import('./life.ts')).shutInWith(bot) : null;
  if (shut) {
    ctx.progress('closing the openings');
    const { placeAt } = await import('./build.ts');
    for (let pass = 0; pass < 3 && openings(bot).length; pass++) {
      for (const p of openings(bot)) try { await placeAt(ctx, shut.item, p, true); } catch (e) { if (ctx.signal.aborted) throw e; }
    }
    if (!openings(bot).length) return `closed the openings round you with ${shut.item} at ${shut.cells.map(p => fmtPos(p)).join(' ')}: nothing that shoots sees you there now`;
  }
  if (nearest[0] && (nearest[0].position.distanceTo(me) > 3.5 || archers.filter(sees).length >= 3) && nearest.some(e => SHOOTER.test(e.name ?? '') && sees(e))) {
    const cover = coverFrom(bot, archers.slice(0, 8));
    if (cover) {
      ctx.progress(`taking cover at ${fmtPos(cover)}`);
      const usual = walkOnly(bot);
      try {
        await gotoGoal(ctx, new goals.GoalBlock(cover.x, cover.y, cover.z), { label: 'to cover', stuckMs: 4000, thinkMs: FLIGHT });
        return `took cover at ${fmtPos(cover)}, ${Math.round(cover.distanceTo(me))}m away: nothing that shoots sees you there now`;
      } catch (e) { if (ctx.signal.aborted) throw e; } finally { usual(); }
    }
  }
  let away = new Vec3(0, 0, 0);
  for (const t of threats) {
    const v = me.minus(t.position); v.y = 0;
    const d = Math.max(v.norm(), 0.5);
    away = away.plus(v.scaled(1 / (d * d)));
  }
  if (away.norm() < 1e-6) {
    if (!threats.length && args.from) throw new ActionError(`no ${args.from} nearby`);
    away = new Vec3(Math.random() - 0.5, 0, Math.random() - 0.5);
  }
  away = away.scaled(1 / away.norm());
  // Straight away from the threat may be into water, where every mob is faster than a swimmer, or off an edge: of
  // the headings within a quarter turn (else of all), take the one nearest to straight away that stays on dry
  // ground for the first steps.
  const lies = (dir: Vec3): string => {
    for (const r of [4, 8, 12]) {
      let found = '';
      for (let y = Math.floor(me.y) + 4; y >= Math.floor(me.y) - 6 && !found; y--) {
        const b = bot.blockAt(new Vec3(Math.floor(me.x + dir.x * r), y, Math.floor(me.z + dir.z * r)));
        found = b?.name === 'water' || b?.name === 'lava' ? b.name : b && b.name !== 'air' && b.boundingBox !== 'empty' ? 'land' : '';
      }
      // (nothing at all down there: a drop, a cliff or the edge of an island over the void, no way to walk either)
      if (found !== 'land') return found || 'drop';
    }
    return 'land';
  };
  const wet = (dir: Vec3) => lies(dir) !== 'land';
  const turn = (v: Vec3, deg: number) => { const a = deg * Math.PI / 180; return new Vec3(v.x * Math.cos(a) - v.z * Math.sin(a), 0, v.x * Math.sin(a) + v.z * Math.cos(a)); };
  // (in steps fine enough to find the one line of a bridge or a ledge; any heading with ground beats none)
  const headings = [0]; for (let d = 10; d <= 180; d += 10) headings.push(d, -d);
  // A way that stands open already (a corridor, a street between walls) is the way out: cutting a new one through
  // rock takes the seconds the retreat was meant to save. When the threat is the very spot (a cloud, a fire: no
  // side is "away" from it), an open way in any direction will do.
  const open = (dir: Vec3) => [1, 2, 3, 4].every(r => {
    const x = Math.floor(me.x + dir.x * r), z = Math.floor(me.z + dir.z * r), y = Math.floor(me.y + 0.01);
    const free = (yy: number) => { const b = bot.blockAt(new Vec3(x, yy, z)); return !!b && b.boundingBox === 'empty' && b.name !== 'water' && b.name !== 'lava'; };
    return [0, 1, -1].some(dy => free(y + dy) && free(y + dy + 1));
  });
  const onSpot = threats.length > 0 && threats.every(t => { const v = me.minus(t.position); v.y = 0; return v.norm() < 2; });
  const all = headings.map(d => turn(away, d)), ahead = all.slice(0, 19);
  away = ahead.find(d => !wet(d) && open(d)) ?? (onSpot ? all.find(d => !wet(d) && open(d)) : undefined)
    ?? ahead.find(d => !wet(d))
    // (a swim is slow, but dry ground beyond the threat is no way out)
    ?? ahead.find(d => lies(d) === 'water') ?? all.find(d => !wet(d)) ?? away;
  const tx = Math.round(me.x + away.x * distance), tz = Math.round(me.z + away.z * distance);
  ctx.progress(`moving away to (${tx},${tz})`);
  await gotoGoal(ctx, new goals.GoalNearXZ(tx, tz, 2), { label: 'away', stuckMs: 6000, thinkMs: FLIGHT });
  const here = bot.entity.position;
  const left = threats.filter(t => t.isValid && t.position.distanceTo(here) <= 32)
    .sort((a, b) => a.position.distanceTo(here) - b.position.distanceTo(here)).slice(0, 3)
    .map(t => `${t.username ?? t.name} ${Math.round(t.position.distanceTo(here))}m ${dirTo(bot, t.position)} at ${fmtPos(t.position.floored())}`);
  return `moved ${Math.round(here.distanceTo(me))}m from ${fmtPos(me)} to ${fmtPos(here)}${left.length ? `; still tracked: ${left.join(', ')}` : ''}`;
}
