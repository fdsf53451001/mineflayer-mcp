import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { enclosureHint } from '../perception/room.ts';
import { isMatureCrop, SEED_FOR } from './farm.ts';
import { ActionError, type ActionContext } from './runtime.ts';
import { goals, gotoGoal, walkOnly, explore, markVisited, raiseFloor, surface, headUnderWater } from './movement.ts';
import { FACES, visibleFace, fmtPos, resolveBlockNames, inventoryCounts, countItem as countItemNow, SPARE, emptyHand } from '../perception/world.ts';
import { sleep, waitFor } from '../util/log.ts';
import { entityDirection } from '../perception/observe.ts';
import { unmarkBuilt, isBuilt, isNaturalBlock, noteChange } from '../body/body.ts';

// a log in a tree, not in a wall: natural (non-persistent) leaves near the top of its trunk
function inTree(bot: Bot, p: Vec3): boolean {
  let top = p.y; while (top < p.y + 30 && /_log$|_stem$/.test(bot.blockAt(new Vec3(p.x, top + 1, p.z))?.name ?? '')) top++;
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (let dy = -1; dy <= 2; dy++) {
    const b = bot.blockAt(new Vec3(p.x + dx, top + dy, p.z + dz));
    if (b && /_leaves$|_wart_block$/.test(b.name) && b.getProperties?.().persistent !== true && b.getProperties?.().persistent !== 'true') return true;
  }
  return false;
}

class MissingTool extends ActionError {
  constructor(message: string, hint: string) { super(message, hint, 'MISSING_TOOL'); }
}

const TIERS = ['netherite', 'diamond', 'iron', 'copper', 'stone', 'golden', 'wooden'];

function toolKind(material: string | null | undefined): string | null {
  if (!material) return null;
  for (const k of ['pickaxe', 'axe', 'shovel', 'hoe', 'sword']) if (material.includes(k)) return k;
  return null;
}

// What is wrong with the tools carried, when the block drops nothing without one that is not among them.
function lacksTool(bot: Bot, block: any): MissingTool | undefined {
  const harvest = block.harvestTools ? Object.keys(block.harvestTools).map(Number) : null;
  if (!harvest || bot.inventory.items().some(i => harvest.includes(i.type))) return;
  const names = harvest.map(id => bot.registry.items[id]?.name).filter(Boolean);
  const weakest = names.sort((a, b) => TIERS.findIndex(t => b.startsWith(t)) - TIERS.findIndex(t => a.startsWith(t)))[0];
  return new MissingTool(`cannot harvest ${block.name}: needs ${weakest ?? 'a better tool'}`,
    `craft a ${weakest} first (craft tool resolves the recipe), then collect again`);
}

// Equip the best tool for a block. Throws with a hint if the block needs a tool we don't have.
export async function equipForBlock(bot: Bot, block: any): Promise<void> {
  const lacking = lacksTool(bot, block);
  if (lacking) throw lacking;
  const items = bot.inventory.items();
  const harvest = block.harvestTools ? Object.keys(block.harvestTools).map(Number) : null;
  const kind = toolKind(block.material);
  const candidates = items.filter(i => (harvest ? harvest.includes(i.type) : kind ? i.name.endsWith('_' + kind) : false));
  if (!candidates.length) {
    // no tool helps: dig by hand rather than wear out a held tool (a hoe or sword loses 2 durability per block)
    if (bot.heldItem && (bot.heldItem as any).maxDurability) await emptyHand(bot);
    return;
  }
  candidates.sort((a, b) => TIERS.findIndex(t => a.name.startsWith(t)) - TIERS.findIndex(t => b.name.startsWith(t)));
  // (soft rock with the tool a walk would take: a good one that is worn is kept for the ore)
  const usual = (bot as any).pathfinder?.bestHarvestTool?.(block), tool = candidates.find(i => i.type === usual?.type) ?? candidates[0];
  if (bot.heldItem?.type !== tool.type) await bot.equip(tool, 'hand');
}

// Shared world (protectBuilds): what the bot may break. Natural terrain, trees, crops and its own blocks; never
// a block of someone else's build (a mob farm's walls are cobblestone too).
const CROPS = /^(wheat|carrots|potatoes|beetroots|nether_wart|melon|pumpkin|cocoa|sweet_berry_bush)$/;
export function mayDig(bot: Bot, pos: Vec3): boolean {
  if (!(bot as any).protectBuilds) return true;
  const b = bot.blockAt(pos);
  if (!b) return false;
  if (isNaturalBlock(b.name) || CROPS.test(b.name) || isBuilt(bot, pos)) return true;
  return /_log$|_stem$/.test(b.name) && inTree(bot, pos);
}
function protectedError(name: string, pos: Vec3): ActionError {
  return new ActionError(`${name} at ${fmtPos(pos)} is part of a player's build: on this server you only break natural terrain, trees, crops and your own blocks`,
    name === 'cobblestone' ? 'mine stone instead (it drops cobblestone), or ask a player for blocks' : 'get it from nature, or ask the owner to break it themselves');
}

class LavaExposure extends ActionError {}

// Piglins guard gold and containers: breaking one where a piglin can see it turns every piglin that sees it hostile,
// gold armour or not. Out of their sight (from below, behind a wall) it is safe.
const PIGLIN_GUARDED = /^(nether_gold_ore|gold_ore|deepslate_gold_ore|gold_block|raw_gold_block|gilded_blackstone|chest|trapped_chest|ender_chest|barrel|\w*shulker_box)$/;
export function checkPiglinWatch(bot: Bot, name: string) {
  if (!PIGLIN_GUARDED.test(name)) return;
  const me = bot.entity.position;
  const watcher = Object.values(bot.entities).find(e => (e.name === 'piglin' || e.name === 'piglin_brute') && e.position.distanceTo(me) <= 16
    && !entityDirection(bot, e).includes('blocked'));
  if (watcher) throw new ActionError(`a ${watcher.name} ${Math.round(watcher.position.distanceTo(me))}m away can see you: breaking ${name} in its sight makes every piglin that sees it attack`,
    'break it out of their sight (from below or behind a wall), or leave it and take another');
}

export function checkLavaExposure(bot: Bot, pos: Vec3) {
  const feet = bot.entity.position.floored();
  // Water beside the block contains the lava: whatever flows into the hole turns to stone there.
  if (FACES.some(d => bot.blockAt(pos.plus(d))?.name === 'water')) return;
  for (const dir of FACES) {
    // Lava does not flow upward. It still matters when removing our own footing.
    if (dir.y < 0 && !feet.equals(pos.offset(0, 1, 0))) continue;
    const neighbor = pos.plus(dir);
    if (bot.blockAt(neighbor)?.name === 'lava')
      throw new LavaExposure(`digging ${fmtPos(pos)} would expose lava at ${fmtPos(neighbor)}`,
        'leave the barrier in place, choose a different route or contain the lava from safe ground');
  }
}

// The block the bot stands on is its floor: with nothing under it, breaking it is a fall (onto rock far below, or
// into the lava under a Nether cave). Refused when no other block holds the feet and the drop is more than 3 or
// ends in lava; the block can still be broken from beside it.
export function checkFooting(bot: Bot, pos: Vec3) {
  const me = bot.entity.position;
  const y = Math.floor(me.y - 0.01);
  if (pos.y !== y) return;   // (in mid-step too: onGround flickers while walking)
  const solid = (p: Vec3) => bot.blockAt(p)?.boundingBox === 'block';
  // what the hitbox (half-width 0.3) rests on, and what would still hold the feet without `pos`:
  // inset, since a block the hitbox only touches at its edge does not hold them
  const cells = (r: number) => {
    const out: Vec3[] = [];
    for (const dx of [-r, r]) for (const dz of [-r, r]) {
      const c = new Vec3(Math.floor(me.x + dx), y, Math.floor(me.z + dz));
      if (!out.some(u => u.equals(c))) out.push(c);
    }
    return out;
  };
  if (!cells(0.3).some(u => u.equals(pos)) || cells(0.2).some(u => !u.equals(pos) && solid(u))) return;
  for (let d = 1; d <= 4; d++) {
    const below = bot.blockAt(pos.offset(0, -d, 0));
    if (below?.name === 'lava') throw new ActionError(`${fmtPos(pos)} is the block you stand on and there is lava ${d} below it`, 'break it from beside it, standing on another block, or leave it');
    if (below?.boundingBox === 'block') return;
    if (d === 4 || !below) throw new ActionError(`${fmtPos(pos)} is the block you stand on and under it is a drop of more than 3 blocks`, 'break it from beside it, standing on another block, or leave it');
  }
}

// A nearby log can be completely screened by its own canopy. Only prune
// generated leaves directly between our eyes and the target, from a standstill.
async function clearCanopy(ctx: ActionContext, pos: Vec3) {
  const { bot } = ctx;
  for (let i = 0; i < 3; i++) {
    ctx.check();
    const eye = bot.entity.position.offset(0, 1.62, 0);
    const ray = pos.offset(0.5, 0.5, 0.5).minus(eye);
    const distance = ray.norm(); // Vec3.normalize mutates the vector.
    if (distance > 4.3 || !bot.entity.onGround || visibleFace(bot, pos)) return;
    const hit = bot.world.raycast(eye, ray.normalize(), distance) as unknown as { position: Vec3 } | null;
    if (!hit || hit.position.equals(pos)) return;
    const b = bot.blockAt(hit.position);
    if (!b?.name.endsWith('_leaves') || String(b.getProperties().persistent) !== 'false' || isBuilt(bot, b.position)) return;
    ctx.progress(`clearing ${b.name} at ${fmtPos(b.position)} blocking ${fmtPos(pos)}`);
    if (!await digBlockAt(ctx, b.position, { stationary: true })) return;
  }
}

// With the head under water, or afloat, a dig takes five times as long.
function slowInWater(bot: Bot, feet: Vec3): boolean {
  const water = (dy: number) => bot.blockAt(feet.offset(0, dy, 0))?.name === 'water';
  return water(1) || (water(0) && bot.blockAt(feet.offset(0, -1, 0))?.boundingBox !== 'block');
}

// Is there ground within reach of one of these blocks where the head stays dry? (Only for a deep one is the search let
// into the water at once.)
function dryStand(bot: Bot, blocks: Vec3[]): boolean {
  const solid = (p: Vec3) => bot.blockAt(p)?.boundingBox === 'block';
  return blocks.slice(0, 4).some(b => {
    for (let y = b.y - 1; y <= b.y + 3; y++) for (let x = b.x - 3; x <= b.x + 3; x++) for (let z = b.z - 3; z <= b.z + 3; z++) {
      const p = new Vec3(x, y, z), above = p.offset(0, 1, 0);
      if (p.offset(0.5, 1.6, 0.5).distanceTo(b.offset(0.5, 0.5, 0.5)) <= 4 && solid(p.offset(0, -1, 0)) && !solid(p) && !solid(above) && bot.blockAt(p)?.name !== 'lava' && !slowInWater(bot, p)) return true;
    }
    return false;
  });
}

// Whichever of these blocks is the least work to get at, counted in steps and digging by the path search itself: the
// nearest in a straight line often lies behind more rock than one that shows in a cave wall.
// Done where the block can be seen, or where it borders the two cells of the player: those are dug by then, but while
// the way is planned they still hide it, and a search that only looks finds no end for a block inside rock.
export class GoalAnyBlock extends goals.Goal {
  pos: Vec3;       // (where the way leads: read by gotoGoal)
  y: number;
  hit?: Vec3;      // the block the route found ends at
  private bot: Bot;
  private each: any[];
  private kinds: (number | undefined)[];
  private wet: boolean;    // may one stand (or swim) in deep water to dig?
  private over = false;
  private found: (p: Vec3) => void;
  constructor(bot: Bot, blocks: Vec3[], wet = true, found: (p: Vec3) => void = () => {}) {
    super();
    this.bot = bot; this.found = found;
    this.pos = blocks[0]; this.y = Math.min(...blocks.map(p => p.y));
    this.each = blocks.map(p => new goals.GoalLookAtBlock(p, bot.world, { reach: 4 }));
    this.kinds = blocks.map(p => bot.blockAt(p)?.type);
    this.wet = wet;
  }
  // One of them was broken on the way (the walk digs through whatever is in it): time to choose again. Without this the
  // search goes on for a place from which a block can be seen that is not there any more. (Asked once a tick.)
  hasChanged(): boolean { return this.over ||= this.each.some((g, i) => this.bot.blockAt(g.pos)?.type !== this.kinds[i]); }
  heuristic(n: Vec3) { let min = Infinity; for (const g of this.each) min = Math.min(min, g.heuristic(n)); return min; }
  isEnd(n: Vec3) {
    if (this.over) return true;
    const borders = (p: Vec3) => { const side = Math.abs(p.x - n.x) + Math.abs(p.z - n.z), up = p.y - n.y; return side === 1 ? up === 0 || up === 1 : side === 0 && (up === -1 || up === 2); };
    const g = this.each.find(g => borders(g.pos) || g.isEnd(n));
    if (!g || (!this.wet && slowInWater(this.bot, new Vec3(n.x, n.y, n.z)))) return false;
    if (!this.hit?.equals(g.pos)) { this.pos = this.hit = g.pos; this.found(g.pos); }
    return true;
  }
}

// Off the ground (the floor just dug out, the last step of a walk, afloat in shallow water) a dig takes five times as
// long, and the time is set when it begins: worth waiting for the feet to touch down. Not where the head would go under.
function landing(bot: Bot): boolean {
  // (the tick after its floor broke the player still counts as on the ground: what is under the feet tells)
  const me = bot.entity.position, carried = [[0.3, 0.3], [0.3, -0.3], [-0.3, 0.3], [-0.3, -0.3]].some(([x, z]) => [0.05, 0.55].some(d => bot.blockAt(me.offset(x, -d, z))?.boundingBox === 'block'));
  if (bot.entity.onGround && carried) return false;
  const p = me.floored();
  for (let d = 1; d <= 3; d++) if (bot.blockAt(p.offset(0, -d, 0))?.boundingBox === 'block') return bot.blockAt(p.offset(0, 2 - d, 0))?.name !== 'water';
  return false;
}

// byHand (the dig action): without the right tool, break the block anyway like a player can, slowly and with no drop.
// Else a bot with no pickaxe in a cave or behind its own wall has no way out. collect still refuses: it wants the drop.
export async function digBlockAt(ctx: ActionContext, pos: Vec3, opts: { byHand?: { count: number }; stationary?: boolean; inPlace?: boolean } = {}): Promise<boolean> {
  try { return await digFrom(ctx, pos, opts); }
  finally { (ctx.bot as any).holding = false; }
}
async function digFrom(ctx: ActionContext, pos: Vec3, opts: { byHand?: { count: number }; stationary?: boolean; inPlace?: boolean }): Promise<boolean> {
  ctx.check();
  const { bot, signal } = ctx;
  let block = bot.blockAt(pos);
  if (!block || block.name === 'air' || block.name === 'cave_air') return false;
  if (!mayDig(bot, pos)) throw protectedError(block.name, pos);
  checkLavaExposure(bot, pos);
  const equip = (b: any, count: boolean) => equipForBlock(bot, b).catch(err => {
    if (!(err instanceof MissingTool) || !(opts.byHand || isBuilt(bot, pos)) || ((b.hardness ?? 99) > 3 && b.name !== 'cobweb')) throw err;   // obsidian etc. would take minutes
    if (count && opts.byHand) opts.byHand.count++;
  });
  await equip(block, false);
  ctx.check();
  const dist = () => bot.entity.position.offset(0, 1.6, 0).distanceTo(pos.offset(0.5, 0.5, 0.5));
  if (opts.stationary) {
    if (dist() > 4.2 || !visibleFace(bot, pos)) return false;
  } else if (block.boundingBox !== 'block') {
    // crops, plants, torches have no collision shape: line-of-sight goals never complete for them; just get in reach
    if (dist() > 4.2) await gotoGoal(ctx, new goals.GoalNear(pos.x, pos.y, pos.z, 2), { label: `to ${block.name} at ${fmtPos(pos)}`, stuckMs: 10_000 });
  } else if (dist() > 4.3 || (!opts.inPlace && !bot.canSeeBlock(block))) {
    // Breaking needs reach, not sight. inPlace (a named position: the dig tool) breaks a block within reach from
    // where the bot stands, seen or not: walking to a spot that sees it digs other blocks on the way and leaves
    // cover. Roaming callers walk to see it, which the server confirms more reliably, and fall back to reach.
    const near = dist() <= 4.3;
    await gotoGoal(ctx, new GoalAnyBlock(bot, [pos], !dryStand(bot, [pos])), { label: `to ${block.name} at ${fmtPos(pos)}`, stuckMs: 10_000 })
      .catch(err => { if (!near || ctx.signal.aborted || dist() > 4.3) throw err; });
  }
  // A walk that failed leaves its goal set, and would go on walking and digging beside this dig: let go of it. It may
  // still have a dig of its own under way (it changes the tool first, then digs): each of the two would cancel the other.
  if ((bot as any).pathfinder?.goal) bot.pathfinder.setGoal(null);
  (bot as any).holding = true;   // (in running water: from here on, not from the first stroke on)
  const handsFree = async () => { for (let i = 0; i < 24 && (bot as any).pathfinder?.isMining?.(); i++) await sleep(25, signal); };
  await handsFree();
  // (the current carried the player off the bank: back up to it before a dig that takes five times as long down here)
  if (!opts.stationary && !opts.inPlace && (block.hardness ?? 0) >= 1 && slowInWater(bot, bot.entity.position.floored()) && dryStand(bot, [pos])) {
    (bot as any).holding = false;
    await gotoGoal(ctx, new GoalAnyBlock(bot, [pos], false), { label: `to dry ground beside ${block.name}`, stuckMs: 3000, thinkMs: 1000 }).catch(err => { ctx.check(); if (dist() > 4.3) throw err; });
    bot.pathfinder.setGoal(null);
    await handsFree();
    bot.clearControlStates();
    (bot as any).holding = true;
  }
  for (let i = 0; i < 30 && landing(bot); i++) await sleep(50, signal);
  block = bot.blockAt(pos);
  if (!block || block.name === 'air') return false;
  ctx.check();
  if (!mayDig(bot, pos)) throw protectedError(block.name, pos);
  // a hard block is not worth breaking with the head under water (5x slower, 25x afloat): stand a block higher first
  if ((block.hardness ?? 0) >= 5 && headUnderWater(bot)) { await raiseFloor(ctx).catch(() => false); block = bot.blockAt(pos) ?? block; }
  await equip(block, true);   // (after the wait: the last dig may have worn the tool out)
  ctx.check();
  checkLavaExposure(bot, pos);
  checkFooting(bot, pos);
  checkPiglinWatch(bot, block.name);
  const onAbort = () => { try { bot.stopDigging(); } catch { /* ignore */ } };
  signal.addEventListener('abort', onAbort, { once: true });
  const dugName = block.name;
  // mineflayer waits without limit for the server to confirm the break; a refused one would hang the action
  const limit = bot.digTime(block) * 1.5 + 5000;
  let timer: NodeJS.Timeout | undefined;
  const digIt = async () => {
    try { await bot.dig(bot.blockAt(pos) ?? block!, true); }
    catch (err: any) {
      if (!/Digging aborted/.test(err?.message ?? '') || signal.aborted || late) throw err;
      await handsFree();
      const still = bot.blockAt(pos);
      if (still && still.boundingBox === 'block') await bot.dig(still, true);
    }
  };
  let late = false;
  try {
    await Promise.race([digIt(), new Promise((_, rej) => { timer = setTimeout(() => {
      late = true;
      try { bot.stopDigging(); } catch { /* ignore */ }
      rej(new ActionError(`the server did not confirm breaking ${dugName} at ${fmtPos(pos)} after ${Math.round(limit / 1000)}s`, 'check the tool and that nothing is in the way, then try again'));
    }, limit); })]);
  } finally { clearTimeout(timer); signal.removeEventListener('abort', onAbort); }
  noteChange(bot, { by: 'me', kind: 'dug', name: dugName, x: pos.x, y: pos.y, z: pos.z });
  unmarkBuilt(bot, pos);   // dug out: no longer the bot's own block to protect
  ctx.check();
  return true;
}

// Dig a set of cells: top layer first; within a layer what the bot can see now, then nearest. A block it cannot
// reach yet (a roof corner hidden behind its neighbours) is tried again once the others are gone.
export async function digCells(ctx: ActionContext, cells: Vec3[]): Promise<{ dug: number; failed: number; lastErr: string }> {
  const { bot } = ctx;
  let dug = 0, lastErr = '';
  let todo = [...cells];
  for (let pass = 0; pass < 3 && todo.length; pass++) {
    const later: Vec3[] = [];
    while (todo.length) {
      ctx.check(); ctx.progress(`clearing: ${dug}/${cells.length}`);
      const me = bot.entity.position;
      const key = (p: Vec3) => { const b = bot.blockAt(p); return -p.y * 1e6 + (b && bot.canSeeBlock(b) ? 0 : 1e3) + p.distanceTo(me); };
      let bi = 0;
      for (let i = 1; i < todo.length; i++) if (key(todo[i]) < key(todo[bi])) bi = i;
      const p = todo.splice(bi, 1)[0];
      try { if (await digBlockAt(ctx, p)) dug++; }
      catch (err: any) { if (ctx.signal.aborted) throw err; later.push(p); lastErr = `${fmtPos(p)}: ${err.message}`; }
    }
    todo = later;
  }
  return { dug, failed: todo.length, lastErr };
}

// Tells of every block this player breaks, whoever asked for it: a walk digs too (a tree climbed through, an ore in
// the way). Returns what ends the watch.
const watchers = new WeakMap<Bot, Set<(b: any) => void>>();
function onBroken(bot: Bot, tell: (b: any) => void): () => void {
  let all = watchers.get(bot);
  if (!all) {
    const told = all = new Set(), dig = bot.dig as any;
    watchers.set(bot, all);
    if (dig) bot.dig = (async (block: any, ...how: any[]) => { await dig.call(bot, block, ...how); for (const t of told) t(block); }) as Bot['dig'];
  }
  all.add(tell);
  return () => { all.delete(tell); };
}

const onGround = (bot: Bot, only?: Set<string>) => Object.values(bot.entities).filter(e => e.name === 'item' && e.isValid !== false && !(e as any).thrownAway
  && (!only || only.has((e as any).getDroppedItem?.()?.name ?? '')));
// Where a drop comes to rest: the server tells of its fall only once a second, until then it seems to hang where the
// block was.
function restsAt(bot: Bot, e: any): Vec3 {
  const p = e.position.clone(), empty = (y: number) => bot.blockAt(new Vec3(Math.floor(p.x), y, Math.floor(p.z)))?.boundingBox === 'empty';
  let y = Math.floor(p.y + 0.01);
  // (on farmland, soul sand or a slab it lies inside the cell of that block)
  for (let i = 0; i < 24 && empty(y) && empty(y - 1) && !/^(water|lava)$/.test(bot.blockAt(new Vec3(Math.floor(p.x), y, Math.floor(p.z)))?.name ?? ''); i++) p.y = --y;
  return p;
}
function nameDrops(bot: Bot, drops: any[]): string {
  const at = drops.map(e => { const i = e.getDroppedItem?.(); return `${i?.count ?? 1} ${i?.name ?? 'item'} at ${fmtPos(restsAt(bot, e).floored())}`; });
  return at.slice(0, 5).join(', ') + (at.length > 5 ? ` and ${at.length - 5} more` : '');
}

// The game hands over what lies within a block of the body, from half a block under the feet to a little over the
// head: there is no need to stand on it, and often no cell to stand in.
const inGrasp = (feet: Vec3, item: Vec3, side = 1.3) => Math.abs(item.x - feet.x) <= side && Math.abs(item.z - feet.z) <= side && item.y >= feet.y - 0.6 && item.y <= feet.y + 2.2;
class GoalDrops extends goals.Goal {
  drops: Vec3[];
  constructor(drops: Vec3[]) { super(); this.drops = drops; }
  heuristic(n: Vec3) { return Math.min(...this.drops.map(d => Math.max(0, Math.hypot(d.x - n.x - 0.5, d.z - n.z - 0.5) - 1) + Math.max(0, Math.abs(d.y - n.y) - 2))); }
  isEnd(n: Vec3) { return this.drops.some(d => inGrasp(new Vec3(n.x + 0.5, n.y, n.z + 0.5), d, 1.1)); }
}

// Pick up what lies near a position, the easiest to reach first. Returns how many stacks were picked up; those that
// cannot be had are added to `left`. digs: what cannot be had on foot may be dug free (a drop in the hole its block left).
export async function pickupNear(ctx: ActionContext, around: Vec3, radius = 6, maxMs = 6000, only?: Set<string>, left = new Set<number>(), digs = false): Promise<number> {
  const { bot } = ctx;
  // The time limit covers navigation too. A distant or stuck drop must not
  // consume the rest of the parent action's budget.
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(maxMs)]);
  const child = { ...ctx, signal, check: () => signal.throwIfAborted() };
  let n = 0, misses = 0;
  const waited = new Set<number>();
  const onCollect = (who: any, what: any) => { if (who === bot.entity && what?.name === 'item') n++; };
  bot.on('playerCollect', onCollect);
  // A drop is not worth changing the world for: walk to it, but neither dig nor place blocks on the way (a block
  // put under the feet to reach a drop over water replaces the water source). Nor is it worth a long way round.
  const usual = walkOnly(bot);
  const walk = bot.pathfinder.movements as any, steps = walk.getNeighbors, reach = Math.max(radius, bot.entity.position.distanceTo(around)) + 4;
  if (steps) walk.getNeighbors = function (node: any) { return steps.call(this, node).filter((m: any) => Math.hypot(m.x - around.x, m.y - around.y, m.z - around.z) <= reach); };
  try {
    await sleep(250, signal);   // (the drop of the last block is on its way)
    for (;;) {
      // (what falls into lava burns: no reason to walk to its edge, or to dig there)
      const drops = onGround(bot, only).filter(e => !left.has(e.id) && e.position.distanceTo(around) <= radius && bot.blockAt(restsAt(bot, e))?.name !== 'lava');
      if (!drops.length) break;
      const beside = drops.filter(e => inGrasp(bot.entity.position, restsAt(bot, e)));
      if (beside.length) {
        // it comes by itself, half a second after it was dropped (two seconds when a player threw it)
        await waitFor(() => signal.aborted || beside.every(e => bot.entities[e.id] !== e), 1100);
        for (const e of beside) (waited.has(e.id) ? left : waited).add(e.id);
        continue;
      }
      try { await gotoGoal(child, new GoalDrops(drops.map(e => restsAt(bot, e))), { label: 'to a dropped item', stuckMs: 3000 }); }
      catch (err) {
        ctx.check();
        if (!signal.aborted && !(err instanceof ActionError)) throw err;
        if (digs && !walk.canDig && !signal.aborted) { walk.canDig = true; continue; }
        for (const e of drops) left.add(e.id);
        break;
      }
      // (it drifts, or fell further while the walk was on)
      if (!drops.some(e => inGrasp(bot.entity.position, restsAt(bot, e))) && ++misses > 3) break;
    }
  } catch (err) {
    ctx.check();
    if (!signal.aborted && !(err instanceof ActionError)) throw err;
  } finally { bot.removeListener('playerCollect', onCollect); if ((bot as any).pathfinder.goal) bot.pathfinder.setGoal(null); usual(); }
  return n;
}

// If navigation stalled far from a cluster, its neighboring blocks would
// repeat almost the same trip. Reconsider them after a different approach.
export function sameFailedApproach(here: Vec3, candidate: Vec3, failed: Vec3[]): boolean {
  return failed.some(p => p.distanceTo(here) > 12 && p.distanceTo(candidate) <= 6);
}

// Deeper targets often require a dive and a return to the surface between
// attempts, and with the head under water a dig takes five times as long: worth a walk of some steps to a dry one.
// Keep them available when there is no shallower alternative.
export function submersionCost(bot: Bot, target: Vec3) {
  let depth = 0;
  for (let i = 1; i <= 5; i++) {
    const name = bot.blockAt(target.offset(0, i, 0))?.name;
    if (name !== 'water' && name !== 'bubble_column' && name !== 'seagrass' && name !== 'tall_seagrass') break;
    depth++;
  }
  return depth > 1 ? 12 + (depth - 1) ** 2 * 2 : 0;
}

// In a flooded hole no route has a first step: nothing is dug beside water, and there is no jump out of it. A ledge cut
// into the wall just over the water line is a bank to swim to.
async function cutLedge(ctx: ActionContext): Promise<void> {
  const { bot } = ctx;
  const solid = (p: Vec3) => bot.blockAt(p)?.boundingBox === 'block';
  let line = bot.entity.position.floored();
  while (bot.blockAt(line.offset(0, 1, 0))?.name === 'water') line = line.offset(0, 1, 0);
  for (const side of FACES.filter(f => !f.y)) {
    const ledge = line.plus(side);
    if (!solid(ledge) || (!solid(ledge.offset(0, 1, 0)) && !solid(ledge.offset(0, 2, 0)))) continue;
    try {
      for (const dy of [2, 1]) {
        await surface(ctx);
        bot.setControlState('jump', true);   // (with the head out of the water a dig takes a fifth of the time)
        await digBlockAt(ctx, ledge.offset(0, dy, 0), { inPlace: true, byHand: { count: 0 } });
      }
      await bot.lookAt(ledge.offset(0.5, 2, 0.5), true);
      bot.setControlState('forward', true);
      await waitFor(() => ctx.signal.aborted || (bot.entity.onGround && !(bot.entity as any).isInWater), 3000);
      return;
    } catch { ctx.check(); }
    finally { bot.setControlState('jump', false); bot.setControlState('forward', false); }
  }
}

// Target after target failed from the same few blocks: it is the place that holds the player (a flooded hole, a pit),
// not the targets. Get out of it before any other is tried.
async function leavePlace(ctx: ActionContext): Promise<void> {
  const { bot } = ctx, here = bot.entity.position.floored(), wet = !!(bot.entity as any).isInWater;
  ctx.progress(`nothing can be reached from ${fmtPos(here)}, getting out of this place first`);
  if (wet) await cutLedge(ctx);
  await gotoGoal(ctx, new goals.GoalInvert(new goals.GoalNearXZ(here.x, here.z, 3)), { label: 'out of this place', stuckMs: 5000 }).catch(err => {
    ctx.check();
    if (bot.entity.position.distanceTo(here) <= 3) throw new ActionError(`the player is held at ${fmtPos(here)}${wet ? ', in water' : ''}: nothing could be reached from there, and the way out failed too (${err.message})`,
      `${enclosureHint(bot) ?? ''} Dig sideways out of it (dig), or place a block under the feet, then collect again.`.trim(), 'STUCK');
  });
}

// The tool these blocks need is gone (worn out): make another from what is carried, as a player would. Gold and
// diamonds are not spent on it unasked. Returns what was made, or throws with what is missing.
async function makeTool(ctx: ActionContext, block: any, gone: ActionError): Promise<string> {
  const { bot } = ctx;
  const { craft, planCraft } = await import('./craft.ts');
  const cheapest = ['stone', 'wooden', 'copper', 'iron'];
  const rank = (n: string) => cheapest.findIndex(t => n.startsWith(t + '_'));
  const fitting = Object.keys(block.harvestTools ?? {}).map(id => bot.registry.items[Number(id)]?.name).filter(n => n && rank(n) >= 0).sort((a, b) => rank(a) - rank(b));
  if (!fitting.length) throw gone;
  // the one that lacks the least; among equals the cheapest
  const lacks = (n: string) => [...planCraft(bot, n, 1).missing], amount = (n: string) => lacks(n).reduce((s, [, v]) => s + v, 0);
  const tool = fitting.sort((a, b) => amount(a) - amount(b))[0];
  if (amount(tool)) throw new MissingTool(`${gone.message}, and for a ${tool} there is missing ${lacks(tool).map(([k, v]) => `${v} ${k}`).join(', ')}`, gone.hint ?? '');
  const type = bot.registry.blocksByName.crafting_table.id;
  const tables = () => bot.findBlocks({ matching: type, maxDistance: 8, count: 8 });
  const before = tables().map(String);
  ctx.progress(`making a ${tool}`);
  await craft(ctx, { item: tool }).catch(async err => {
    ctx.check();
    // at the bottom of a shaft there is no room for a table, and no pickaxe to make some: the bare hand does it, slowly
    const walls = FACES.filter(f => !f.y).map(f => bot.blockAt(bot.entity.position.floored().offset(f.x, 1, f.z))!)
      .filter(b => b?.boundingBox === 'block' && !isBuilt(bot, b.position)).sort((a, b) => bot.digTime(a) - bot.digTime(b));
    if (!walls.length) throw err;
    await digBlockAt(ctx, walls[0].position, { inPlace: true, byHand: { count: 0 } });
    await craft(ctx, { item: tool });
  });
  // the table put down for it goes on with the player: the next tool needs it again
  const own = tables().find(p => !before.includes(String(p)));
  if (own) await digBlockAt(ctx, own, { inPlace: true }).catch(() => ctx.check());
  return tool;
}

export async function collect(outer: ActionContext, args: { block: string; count?: number; max_distance?: number }, ready?: () => string | undefined): Promise<string> {
  const { bot } = outer;
  let names = resolveBlockNames(bot, args.block);
  // asked for by the name of something a block only sometimes drops (flint): mine the blocks that drop it, count it alone
  let only: string | null = null;
  const asItem = !bot.registry.blocksByName[args.block] && bot.registry.itemsByName[args.block];
  if (asItem) {
    const loot = Object.values((bot.registry as any).blockLoot ?? {}).filter((l: any) => l.block !== args.block && l.drops?.some((d: any) => d.item === args.block))
      // (the loot table still calls short_grass by its old name)
      .map((l: any) => l.block === 'grass' && !bot.registry.blocksByName.grass ? 'short_grass' : l.block).filter((n: string) => bot.registry.blocksByName[n]);
    if (loot.length) { names = [...new Set([...names, ...loot])]; only = args.block; }
  }
  // what gives the same thing when dug by hand is as good (dirt: grass blocks too)
  else if (names.length === 1 && names[0] === args.block) for (const l of Object.values((bot.registry as any).blockLoot ?? {}) as any[])
    if (l.block !== args.block && bot.registry.blocksByName[l.block] && l.drops?.some((d: any) => d.item === args.block && d.noSilkTouch)) names.push(l.block);
  if (!names.length) throw new ActionError(`unknown block "${args.block}"`, bot.registry.entitiesByName[args.block]
    ? `${args.block} is a mob, not a block: use attack target=${args.block}, then pick up its drops`
    : 'use the exact block id, e.g. oak_log, stone, iron_ore, sand');
  const ids = new Set(names.map(n => bot.registry.blocksByName[n].id));
  const want = Math.max(1, Math.min(args.count ?? 1, 128));
  const maxDistance = Math.max(0, Math.min(args.max_distance ?? 96, 256));
  const start = bot.entity.position.clone();
  const skip = new Set<string>();
  const failedApproaches: Vec3[] = [];
  const origin = start.floored();
  const invBefore = inventoryCounts(bot);
  // count what actually reached the inventory: the block's drops (stone -> cobblestone, iron_ore -> raw_iron)
  const dropNames = new Set<string>();
  for (const n of names) {
    const b = bot.registry.blocksByName[n];
    dropNames.add(n);
    for (const d of (b.drops ?? []) as any[]) { const it = bot.registry.items[typeof d === 'number' ? d : d?.drop?.id ?? d?.id]; if (it) dropNames.add(it.name); }
  }
  // crops: count the harvest, not the seeds that drop too
  const CROP_PRODUCT: Record<string, string> = { wheat: 'wheat', carrots: 'carrot', potatoes: 'potato', beetroots: 'beetroot', nether_wart: 'nether_wart' };
  if (names.every(n => CROP_PRODUCT[n])) { dropNames.clear(); for (const n of names) dropNames.add(CROP_PRODUCT[n]); }
  if (only) { dropNames.clear(); dropNames.add(only); }
  const gained = () => [...dropNames].reduce((s, n) => s + Math.max(0, (countItemNow(bot, n)) - (invBefore.get(n) ?? 0)), 0);
  // shared world: a block that never occurs in nature (cobblestone, planks, bricks) can only come from someone's build
  if ((bot as any).protectBuilds && !names.some(n => isNaturalBlock(n) || CROPS.test(n) || /_log$|_stem$/.test(n)))
    throw new ActionError(`${args.block} does not occur in nature here, so every ${args.block} nearby is part of a player's build, which you must not break`,
      /cobblestone/.test(args.block) ? 'collect stone instead: mining stone gives cobblestone' : /planks/.test(args.block) ? 'collect logs from trees and craft planks' : 'make it from natural materials, or ask a player');
  let mined = 0, explores = 0, lastErr = '', replanted = 0, failStreak = 0;
  let lastFailure: ActionError | undefined;
  // whatever it is doing, the status says how far the order is (one that is cut short is taken up from there)
  const ctx: ActionContext = { ...outer, progress: t => outer.progress(`${args.block}: ${gained()}/${want} collected, ${t}`) };
  const where: Vec3[] = [], made: string[] = [], left = new Set<number>();   // where it was mined; tools made; drops given up
  const unwatch = onBroken(bot, b => {
    if (!ids.has(b.type)) return;
    mined++; where.push(b.position);
    if (bot.pathfinder?.isMining?.()) noteChange(bot, { by: 'me', kind: 'dug', name: b.name, x: b.position.x, y: b.position.y, z: b.position.z });
  });
  // drops picked up, those not asked for too (flint out of gravel); the inventory alone does not tell: some may be used on the way
  const loot = new Set([...dropNames, ...names.flatMap(n => ((bot.registry as any).blockLoot?.[n]?.drops ?? []).map((d: any) => d.item))]);
  let came = 0;
  const onCollect = (who: any, e: any) => { const i = e.getDroppedItem?.(); if (who === bot.entity && i && loot.has(i.name)) came += i.count; };
  bot.on('playerCollect', onCollect);
  // A drop cannot be picked up in its first half second: stopping for each one costs more than the digging. They are
  // fetched together, before the player leaves them behind. `held` and `counted`: gained and mined at the last time.
  let held = 0, counted = 0;
  const loose = () => mined - counted;
  const lying = () => onGround(bot, dropNames).filter(e => where.some(p => p.distanceTo(e.position) <= 8));
  const count = (drops: any[]) => drops.reduce((n, e) => n + (e.getDroppedItem?.()?.count ?? 1), 0);
  const gather = async () => {
    left.clear();   // what could not be had from a treetop, or before the last blocks were dug, may be a step away now
    await pickupNear(ctx, bot.entity.position.floored(), 10, 4000 + 400 * loose(), dropNames, left, true);
    await waitFor(() => gained() >= held + loose(), 150);
    held = gained(); counted = mined;
    for (const e of lying()) left.add(e.id);
  };
  // something to fetch: also what shows up after its time (a server that lags tells of a drop seconds later)
  const unfetched = () => loose() > 0 || lying().some(e => !left.has(e.id));
  let stuck: { at: Vec3; times: number; targets: Vec3[] } | undefined, leaves = 0;   // how many targets failed from one and the same place, and which of them may do from another
  const again = new Set<string>();   // those given a second try from another place
  markVisited(bot);
  // blocks the pathfinder can pillar with: without any, blocks high above the ground cannot be reached
  const TREE = /_log$|_stem$/;
  // nearest first; blocks below cost extra (digging down), and so do blocks high above their ground when
  // there is nothing to pillar with (a trunk whose lower logs are gone, the top of a tall tree)
  const cost = (p: Vec3, canPillar: boolean) => {
    const me = bot.entity.position;
    let c = p.distanceTo(me) + Math.max(0, me.y - p.y) * 2 + submersionCost(bot, p);
    if (!canPillar) {
      // the first solid block under it that is not part of the same thing (trunk, leaves)
      const groundAt = (x: number, z: number, top = p.y - 1) => {
        for (let y = top; y > p.y - 12; y--) { const b = bot.blockAt(new Vec3(x, y, z)); if (b && b.boundingBox === 'block' && !ids.has(b.type) && !b.name.endsWith('_leaves')) return y; }
        return p.y - 12;
      };
      const ground = groundAt(p.x, p.z);
      c += Math.max(0, p.y - ground - 5) * 10;
      if (TREE.test(bot.blockAt(p)?.name ?? '')) {
        // a log left hanging (a cut trunk, a treetop): from the highest ground under or beside it the eyes are
        // 2.62 above that ground, and past 4.5 more the log cannot be reached at all
        let stand = ground;
        for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) if (dx || dz) stand = Math.max(stand, groundAt(p.x + dx, p.z + dz, p.y));
        if (p.y + 0.5 - stand - 2.62 > 4.5) c += 1000;
        // a log far below is a mine support: going down there bare-handed costs more than it brings
        else if (bot.entity.position.y - p.y > 12) c += 1000;
      }
    }
    return c;
  };
  const most = want * (only ? 30 : 3);   // (flint: one gravel in ten)
  let wet = false;   // digging from deep water: only for what lies deep itself, and where there is no dry way
  // within the hand's reach and in sight
  const inHand = (p: Vec3) => {
    if (bot.entity.position.offset(0, 1.62, 0).distanceTo(p.offset(0.5, 0.5, 0.5)) > 4.2) return false;
    if (!wet && !submersionCost(bot, p) && slowInWater(bot, bot.entity.position.floored())) return false;
    const b = bot.blockAt(p);
    return !!b && ids.has(b.type) && bot.canSeeBlock(b);
  };
  let found: Vec3[] = [];   // what the last search for blocks gave
  const near = (a: Vec3, all: Vec3[], r: number) => all.some(p => p.distanceTo(a) <= r);
  try {
    for (;;) {
      ctx.check();
      // A bootstrap recipe can be ready from mixed drops, including blocks
      // broken while pathfinding. Check before committing to another trip.
      const item = ready?.();
      if (item) return `materials ready for ${item}; collected ${gained()}/${want} ${args.block}, stopping early`;
      // enough is broken: fetch it, and go on if it was less than it should be (a recipe is ready only with it in the bag)
      const due = only ? gained() + count(lying().filter(e => !left.has(e.id))) : Math.max(held + loose(), gained() + count(lying().filter(e => !left.has(e.id))));   // (some give several)
      if ((gained() >= want || due >= want || mined >= most || ready) && loose()) { await gather(); continue; }
      if (gained() >= want) break;
      if (mined >= most) { lastErr = `${mined} blocks gave no more than that`; break; }
      if (failStreak >= 6) { lastErr = `${failStreak} targets in a row were unreachable (last: ${lastErr})`; break; }
      if (bot.inventory.emptySlotCount() === 0) {
        if (!mined) throw new ActionError('inventory is full', 'store or drop unneeded items before collecting');
        lastErr = 'inventory is full';
        break;
      }
      // A short search must not pick a distant block or trigger a 40-block trip.
      // Check the loaded terrain before moving, even if the nearest match is over 48m away.
      const travelled = origin.distanceTo(bot.entity.position.floored());
      const radius = Math.min(80, Math.ceil(maxDistance + travelled));
      const canPillar = bot.inventory.items().some(i => SPARE.includes(i.name));
      // The search goes through all the terrain in range and holds up everything else, a second when there is little to
      // find: not again for each block of a vein, while the last one still has some within reach.
      const known = found.filter(p => !skip.has(p.toString()) && inHand(p) && isMatureCrop(bot.blockAt(p)!) && cost(p, canPillar) < 1000);
      const candidates = known.length ? known : found = bot.findBlocks({
        matching: [...ids], maxDistance: Math.max(1, radius), count: 64,
        useExtraInfo: b => b.position.distanceTo(origin) <= maxDistance &&
          !skip.has(b.position.toString()) && !sameFailedApproach(bot.entity.position, b.position, failedApproaches) &&
          isMatureCrop(b) && mayDig(bot, b.position),
      });
      if (!candidates.length) {
        if (unfetched()) { await gather(); continue; }
        if (failedApproaches.length) break;
        const leg = Math.min(40, Math.floor(maxDistance - travelled - 1));
        if (leg < 16 || maxDistance <= 48 || explores >= 4) break;
        explores++;
        ctx.progress(`none in range, exploring (${explores}/4)`);
        await explore(ctx, { distance: leg });
        continue;
      }
      const ranked = candidates.map(p => {
        // a vein is worth a longer walk than a lone ore: the way there is shared by all of it
        const vein = Math.min(6, candidates.reduce((n, q) => n + (Math.abs(q.x - p.x) <= 2 && Math.abs(q.y - p.y) <= 2 && Math.abs(q.z - p.z) <= 2 ? 1 : 0), 0));
        const c = cost(p, canPillar);
        return { p, score: c >= 1000 ? c : c / Math.sqrt(vein) };
      }).sort((a, b) => a.score - b.score);
      if (ranked[0].score >= 1000) {
        // every match left in range hangs out of reach (cut trunks, treetops): skip them all at once
        for (const r of ranked) skip.add(r.p.toString());
        lastErr = `the ${args.block} left nearby is out of reach (hanging above the ground, or deep underground) and you carry nothing to pillar with; for hanging logs collect about 8 dirt (by hand works) and collect again, then the path pillars up; or explore for whole trees`;
        continue;
      }
      // what holds lava back stays where it is
      const barrier = ranked.filter(r => { try { checkLavaExposure(bot, r.p); return false; } catch (err: any) { lastErr = err.message; lastFailure = err; return true; } });
      if (barrier.length) { for (const r of barrier) skip.add(r.p.toString()); continue; }
      // first what the hand reaches from here; else whichever good one the path search finds the least work to get at
      const hand = ranked.find(r => r.score < 1000 && inHand(r.p))?.p;
      const good = hand ? [hand] : ranked.filter(r => r.score < 1000 && r.score <= ranked[0].score * 2 + 4).slice(0, 24).map(r => r.p);
      const me = bot.entity.position.clone();
      if (!hand && unfetched() && (!near(me, good, 6) || lying().some(e => !left.has(e.id) && !near(restsAt(bot, e), good, 6)))) { await gather(); continue; }
      const say = (p: Vec3) => ctx.progress(`next at ${fmtPos(p)}${hand ? '' : `, ${Math.round(p.distanceTo(bot.entity.position))}m away`}`);
      say(good[0]);
      let target = hand, goal: GoalAnyBlock | undefined, dug = false;
      const first = bot.blockAt(good[0]), tree = !!first?.name.endsWith('_log');
      try {
        if (first) await equipForBlock(bot, first);   // (no walk for what cannot be harvested on arrival)
        if (!target && tree) { await clearCanopy(ctx, good[0]); if (inHand(good[0])) target = good[0]; }
        if (!target) {
          goal = new GoalAnyBlock(bot, good, wet || (good.every(p => submersionCost(bot, p) > 0) && !dryStand(bot, good)), say);
          await gotoGoal(ctx, goal, { label: `to ${first?.name ?? args.block} at ${fmtPos(good[0])}`, stuckMs: stuck ? 3000 : 10_000, checkDig: () => first ? lacksTool(bot, first) : undefined }).catch(async err => {
            ctx.check();
            if (!tree || !(err instanceof ActionError) || !['STUCK', 'NO_PATH'].includes(err.code)) throw err;
            target = goal!.hit ?? good[0];
            await clearCanopy(ctx, target);
            if (!await digBlockAt(ctx, target, { stationary: true })) throw err;
            dug = true;
          });
          if (!target && goal.hasChanged()) continue;
          target ??= goal.hit ?? good[0];
        }
        const cropName = bot.blockAt(target)?.name ?? '';
        if (dug || await digBlockAt(ctx, target)) {
          // replant harvested crops when we have the seed, like a player would
          const seed = SEED_FOR[cropName];
          const soil = bot.blockAt(target.offset(0, -1, 0));
          if (seed && countItemNow(bot, seed) && soil && (soil.name === 'farmland' || soil.name === 'soul_sand')) {
            try {
              const it = bot.inventory.items().find(i => i.name === seed)!;
              await bot.equip(it, 'hand'); await bot.waitForTicks(2);
              ctx.check();
              await bot.activateBlock(soil, new Vec3(0, 1, 0), new Vec3(0.5, 1, 0.5));
              replanted++;
            } catch { ctx.check(); /* replanting is optional */ }
          }
          failStreak = 0; stuck = undefined;
          failedApproaches.length = 0;
        } else skip.add(target.toString());
      } catch (err: any) {
        if (ctx.signal.aborted) throw err;
        if (bot.pathfinder?.goal) bot.pathfinder.setGoal(null);   // (a walk that failed goes on otherwise)
        if (err instanceof MissingTool) {
          try { made.push(await makeTool(ctx, first ?? bot.registry.blocksByName[names[0]], err)); continue; }
          catch (e: any) { ctx.check(); if (!mined) throw e; lastErr = e.message; break; }
        }
        if (goal && !goal.hit && !wet && err.code === 'NO_PATH') { wet = true; continue; }
        failStreak++;
        lastFailure = err instanceof ActionError ? err : undefined;
        lastErr = err.message;
        const failed = target ? [target] : goal?.hit ? [goal.hit] : good;
        ctx.progress(`target ${fmtPos(failed[0])} failed: ${err.message}`);
        const barred = !!lastFailure && ['STUCK', 'NO_PATH'].includes(lastFailure.code), here = bot.entity.position;
        // much nearer than before: the way is long, not barred
        if (barred && !near(here, failed, Math.min(...failed.map(p => p.distanceTo(me))) - 4)) {
          if (failed[0].distanceTo(here) > 12) failedApproaches.push(failed[0]);
          for (const p of failed) {
            skip.add(p.toString());
            // the same column higher up (the rest of that trunk) is no easier to reach
            for (let y = p.y + 1; y <= p.y + 12; y++) { const q = new Vec3(p.x, y, p.z), b = bot.blockAt(q); if (!b || !ids.has(b.type)) break; skip.add(q.toString()); }
          }
        } else if (!barred) skip.add(failed[0].toString());
        if (!barred) continue;
        if (!stuck || stuck.at.distanceTo(here) > 3) stuck = { at: here.clone(), times: 0, targets: [] };
        // failed from two places: it is the target and not the place. It stays skipped, and what lies further off has its turn.
        const fresh = failed.filter(p => !again.has(p.toString()));
        stuck.targets.push(...fresh);
        if (!fresh.length || (stuck.times += fresh.length) < 2) continue;
        if (++leaves > 2) break;
        try { await leavePlace(ctx); }
        catch (e: any) { ctx.check(); lastErr = e.message; lastFailure = e; break; }
        // it was the place: what failed there is a target again
        for (const p of stuck.targets) { skip.delete(p.toString()); again.add(p.toString()); }
        failedApproaches.length = 0;
        stuck = undefined;
      }
    }
    // before a drop is given up for lost: a server that lags may still be about to tell of it
    if (!only && gained() < want) await waitFor(() => ctx.signal.aborted || came + count(lying()) >= mined, 1500);
    ctx.check();
    if (unfetched()) await gather();
  } finally { unwatch(); bot.removeListener('playerCollect', onCollect); }
  const got = [...inventoryCounts(bot)].map(([k, v]) => [k, v - (invBefore.get(k) ?? 0)] as const).filter(([, d]) => d > 0);
  const gotText = got.map(([k, d]) => `${k} +${d}`).join(', ') || 'nothing';
  if (mined === 0 && !lastErr) throw new ActionError(
    `no available ${args.block} found within ${maxDistance} blocks of ${fmtPos(origin)}`,
    'try a larger search radius or a different location', 'MISSING_RESOURCE');
  if (mined === 0 && !gained()) throw new ActionError(`collected no ${args.block}${lastErr ? ` (last error: ${lastErr})` : ''}`,
    lastFailure?.hint ?? (explores ? `none found after exploring ${explores} times; try another direction/biome, or read a skill on where it is found` : 'targets were unreachable (high up, across water or behind cliffs); carry some dirt or cobblestone to pillar up, or go_to another spot with more of them first'),
    lastFailure?.code);
  const g = gained(), rest = lying();
  const overLava = (p: Vec3) => { for (let d = 1; d <= 16; d++) { const b = bot.blockAt(p.offset(0, -d, 0)); if (!b || b.name === 'lava' || b.boundingBox === 'block') return b?.name === 'lava'; } return false; };
  let gone = only ? 0 : Math.max(0, mined - came - count(rest));
  // a server that lags behind puts a block back that was dug: no drop, and it is dug once more or still there
  const back = Math.min(gone, where.filter((p, i) => ids.has(bot.blockAt(p)?.type ?? -1) || where.findIndex(q => q.equals(p)) < i).length);
  mined -= back; gone -= back;
  return `collected ${g}/${want}${(args.count ?? 1) > want ? ` (${want} is the most for one call: call again for the rest)` : ''} ${args.block} (mined ${mined} blocks; inventory ${gotText}${replanted ? `; replanted ${replanted}` : ''}${made.length ? `; made ${made.join(', ')}, there was no tool for it left` : ''})` +
    (rest.length ? `; still on the ground: ${nameDrops(bot, rest)}` : '') + (gone > 0 ? `; ${gone} of the mined blocks left nothing to be found${where.some(overLava) ? ' (there is lava under some of them, and what falls in burns: put a block under the ore first)' : ''}` : '') +
    (g < want ? `; stopped early: ${lastErr || 'no more found in range'}` : '');
}

export async function pickup(ctx: ActionContext, args: { radius?: number }): Promise<string> {
  const r = Math.min(Math.max(args.radius ?? 16, 1), 16);
  const from = ctx.bot.entity.position.clone();
  // (asked for no distance: what fell down a shaft is not worth leaving this level for)
  const deep = args.radius == null ? onGround(ctx.bot).filter(e => e.position.distanceTo(from) <= r && Math.abs(e.position.y - from.y) > 5) : [], ids = new Set(deep.map(e => e.id));
  // (what cannot be had on foot may cost a few blocks: a pillar one stands on, a hole it fell into; not the walls of a cell)
  const n = await pickupNear(ctx, from, r, 20_000, undefined, new Set(ids), !enclosureHint(ctx.bot));
  const left = onGround(ctx.bot).filter(e => e.position.distanceTo(from) <= r && !ids.has(e.id));
  if (deep.length && !left.length) return `picked up ${n} dropped item stack(s); on another level, not fetched (radius=16 goes there): ${nameDrops(ctx.bot, deep)}`;
  if (n) return `picked up ${n} dropped item stack(s)${left.length ? `; out of reach: ${nameDrops(ctx.bot, left)}` : ''}`;
  if (left.length) throw new ActionError(`${left.length} dropped item stack(s) within ${r} blocks, none reachable within a few steps: ${nameDrops(ctx.bot, left)}`, enclosureHint(ctx.bot));
  // (what the player threw away itself is left alone, until it is asked for)
  const thrown = Object.values(ctx.bot.entities).filter(e => e.name === 'item' && e.isValid !== false && (e as any).thrownAway && e.position.distanceTo(from) <= r);
  if (thrown.length && args.radius == null) return `no dropped items nearby but what you threw away yourself: ${nameDrops(ctx.bot, thrown)} (with radius=${r} it is picked up)`;
  if (thrown.length) { for (const e of thrown) (e as any).thrownAway = false; return pickup(ctx, args); }
  return 'no dropped items nearby';
}

// Dig a single block or a box region (top layer first). For tunnels, stairs, clearing space.
export async function dig(ctx: ActionContext, args: { x: number; y: number; z: number; to_x?: number; to_y?: number; to_z?: number }): Promise<string> {
  const { bot } = ctx;
  const a = new Vec3(args.x, args.y, args.z);
  const b = new Vec3(args.to_x ?? args.x, args.to_y ?? args.y, args.to_z ?? args.z);
  const min = new Vec3(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.min(a.z, b.z));
  const max = new Vec3(Math.max(a.x, b.x), Math.max(a.y, b.y), Math.max(a.z, b.z));
  const volume = (max.x - min.x + 1) * (max.y - min.y + 1) * (max.z - min.z + 1);
  if (volume > 256) throw new ActionError(`region too large (${volume} blocks, max 256)`);
  let dug = 0, failed = 0, lastErr = '';
  const byHand = { count: 0 };
  // Top layer first. A box no taller than a passage (a tunnel, a doorway) is dug column by column from the end
  // nearer the bot, so that it walks through what it has dug and not through rock to the far end.
  const cells: Vec3[] = [];
  for (let y = max.y; y >= min.y; y--) for (let x = min.x; x <= max.x; x++) for (let z = min.z; z <= max.z; z++) cells.push(new Vec3(x, y, z));
  if (max.y - min.y <= 2) {
    const me = bot.entity.position;
    const far = (c: Vec3) => (c.x + 0.5 - me.x) ** 2 + (c.z + 0.5 - me.z) ** 2;
    cells.sort((c, d) => far(c) - far(d) || d.y - c.y);
  }
  for (const p of cells) {
    ctx.check();
    const blk = bot.blockAt(p);
    if (!blk || ['air', 'cave_air', 'water', 'lava'].includes(blk.name)) continue;
    ctx.progress(`digging ${blk.name} at ${fmtPos(p)} (${dug} done)`);
    try { if (await digBlockAt(ctx, p, { byHand, inPlace: true })) dug++; }
    catch (err: any) { if (ctx.signal.aborted || err instanceof LavaExposure) throw err; failed++; lastErr = err.message; if (err instanceof MissingTool) throw err; }
  }
  // only what lies right here: dig is used to stay under cover, and a walk to a drop 6 blocks off left the cover
  // (through a wall, into a flooded cave) for junk thrown away earlier
  await pickupNear(ctx, bot.entity.position.floored(), 2, 2000).catch(() => 0);
  if (!dug && failed) throw new ActionError(`could not dig: ${lastErr}`, enclosureHint(bot));
  return `dug ${dug} block(s)${byHand.count ? ` (${byHand.count} by hand without the right tool: slow, nothing dropped)` : ''}${failed ? `, ${failed} failed (${lastErr})` : ''}`;
}
