import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { ActionError, type ActionContext } from './runtime.ts';
import { inspectPen } from '../perception/room.ts';
import { use } from './farm.ts';
import { goals, gotoGoal } from './movement.ts';
import { countItem, fmtPos, emptyHand } from '../perception/world.ts';
import { sleep } from '../util/log.ts';

// Food an animal follows (and breeds with). A player holding it is followed from about 8 blocks.
const FOOD: Record<string, string[]> = {
  sheep: ['wheat'], cow: ['wheat'], mooshroom: ['wheat'], goat: ['wheat'],
  pig: ['carrot', 'potato', 'beetroot'], chicken: ['wheat_seeds', 'beetroot_seeds', 'melon_seeds', 'pumpkin_seeds'],
  rabbit: ['carrot', 'dandelion', 'golden_carrot'], horse: ['golden_apple', 'golden_carrot'], donkey: ['golden_apple', 'golden_carrot'],
  llama: ['hay_block'], camel: ['cactus'], frog: ['slime_ball'], turtle: ['seagrass'], fox: ['sweet_berries'],
};

const animalsOf = (bot: Bot, kind: string, around: Vec3, r: number) =>
  Object.values(bot.entities).filter(e => e.name === kind && e.isValid !== false && e.position.distanceTo(around) <= r);

// Lead animals to a spot by holding their food: gather them, then walk at their pace, waiting when they fall behind.
type Point = { x: number; y: number; z: number };
type LureArgs = Point & { animal: string; count?: number; gate?: Point };

export async function lure(ctx: ActionContext, args: LureArgs): Promise<string> {
  if (!args.gate) return lead(ctx, args);
  const { bot } = ctx;
  const gate = new Vec3(args.gate.x, args.gate.y, args.gate.z).floored();
  const dest = new Vec3(args.x, args.y, args.z).floored();
  const kind = args.animal.replace(/^minecraft:/, '').replace(/s$/, '');
  const pen = inspectPen(bot, gate);
  if (!pen.cells?.has(`${dest.x},${dest.z}`) || gate.y !== dest.y)
    throw new ActionError('target must be inside a flat pen behind the specified gate', pen.text);
  const gateOpen = () => {
    const b = bot.blockAt(gate);
    if (!b?.name.endsWith('_fence_gate')) throw new ActionError('gate no longer present');
    return b.getProperties().open === true;
  };
  const inside = [new Vec3(1,0,0), new Vec3(-1,0,0), new Vec3(0,0,1), new Vec3(0,0,-1)]
    .find(d => pen.cells!.has(`${gate.x+d.x},${gate.z+d.z}`));
  if (!inside) throw new ActionError('cannot identify the inside of this gate');
  const exit = gate.minus(inside);
  const wanted = Math.max(1, Math.min(args.count ?? 1, 8));
  const count = () => {
    const now = inspectPen(bot, gate);
    return [...(now.ids ?? [])].filter(id => bot.entities[id]?.name === kind).length;
  };
  if (!gateOpen() && count() >= wanted) return `gate closed, ${count()} ${kind} inside`;
  if (!FOOD[kind]?.some(item => countItem(bot, item) > 0))
    throw new ActionError(`no suitable food for ${kind}`);
  if (!animalsOf(bot, kind, bot.entity.position, 40).length)
    throw new ActionError(`no ${kind} within 40 blocks`);
  let result = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    ctx.check();
    if (!gateOpen()) {
      await use(ctx, gate);
      if (!gateOpen()) throw new ActionError('could not open pen gate');
    }
    try {
      result = await lead(ctx, args);
      ctx.check();
      await gotoGoal(ctx, new goals.GoalBlock(exit.x, exit.y, exit.z), { label: 'leaving the pen', stuckMs: 6000 });
    } catch (err) {
      ctx.check();
      if (gateOpen() && bot.entity.position.distanceTo(gate) <= 3) await use(ctx, gate);
      throw err;
    }
    ctx.check();
    if (gateOpen()) await use(ctx, gate);
    await sleep(700, ctx.signal);
    if (gateOpen()) throw new ActionError('could not close pen gate');
    const n = count();
    if (n >= wanted) return `gate closed, ${n} ${kind} inside after ${attempt} attempt(s)`;
    ctx.progress(`gate closed but only ${n}/${wanted} ${kind} inside after attempt ${attempt}`);
  }
  throw new ActionError(`gate closed with only ${count()}/${wanted} ${kind} inside after 3 attempts`, result);
}

async function lead(ctx: ActionContext, args: LureArgs): Promise<string> {
  const { bot } = ctx;
  const kind = args.animal.replace(/^minecraft:/, '').replace(/s$/, '');
  const foods = FOOD[kind];
  if (!foods) throw new ActionError(`do not know what ${args.animal} follows`, `known: ${Object.keys(FOOD).join(', ')}`);
  const food = foods.find(f => countItem(bot, f) > 0);
  if (!food) throw new ActionError(`${kind} follow ${foods.join(' or ')}, and there is none in the inventory`);
  const dest = new Vec3(Math.floor(args.x), Math.floor(args.y), Math.floor(args.z));
  const want = Math.max(1, Math.min(args.count ?? 6, 8));
  const hold = async () => { ctx.check(); if (bot.heldItem?.name !== food) await bot.equip(bot.inventory.items().find(i => i.name === food)!, 'hand'); };

  // 1) gather: walk up to each animal (nearest first) until enough follow
  const pool = animalsOf(bot, kind, bot.entity.position, 40).sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position));
  if (!pool.length) throw new ActionError(`no ${kind} within 40 blocks`, 'explore or use find to locate some first');
  const group = new Set<number>();
  for (const a of pool) {
    if (group.size >= want) break;
    ctx.check();
    if (!bot.entities[a.id]) continue;
    ctx.progress(`gathering ${kind}: ${group.size}/${want}`);
    await hold();
    if (a.position.distanceTo(bot.entity.position) > 4) {
      try { await gotoGoal(ctx, new goals.GoalNear(a.position.x, a.position.y, a.position.z, 3), { label: `to a ${kind} at ${fmtPos(a.position)}`, stuckMs: 8000 }); }
      catch (err) { if (ctx.signal.aborted) throw err; continue; }
    }
    await hold();
    await sleep(1200, ctx.signal);
    // everything of this kind that is close now is following
    for (const e of animalsOf(bot, kind, bot.entity.position, 6)) group.add(e.id);
  }
  if (!group.size) throw new ActionError(`could not get close to any ${kind}`);

  // 2) lead: walk to the destination; stop and wait whenever the group falls behind
  const members = () => [...group].map(id => bot.entities[id]).filter(Boolean);
  const lost = new Map<number, number>();
  const deadline = Date.now() + 240_000;
  let waits = 0;
  // progress: the group's distance to the destination must shrink; if it has not for 30 s, stop and say why
  const groupDist = () => { const ms = members(); return ms.length ? Math.max(...ms.map(e => e.position.distanceTo(dest))) : 0; };
  let best = groupDist(), bestAt = Date.now(), stalled = '';
  while (bot.entity.position.distanceTo(dest.offset(0.5, 0, 0.5)) > 1.6) {
    ctx.check();
    if (Date.now() > deadline) break;
    const gd = groupDist();
    if (gd < best - 1) { best = gd; bestAt = Date.now(); }
    else if (Date.now() - bestAt > 30_000) {
      const me = bot.entity.position;
      const steep = members().filter(e => Math.abs(e.position.y - me.y) >= 2).map(e => `${fmtPos(e.position)} is ${Math.round(e.position.y - me.y)} blocks ${e.position.y > me.y ? 'above' : 'below'} you`);
      stalled = `the ${kind} stopped coming closer` + (steep.length ? ` (${steep.join(', ')}: animals cannot climb more than 1 block or follow down a cliff; take a route on walkable ground at their level, or build the pen where they are)` : ' (blocked by terrain, water or fences: pick a route on open ground)');
      break;
    }
    await hold();
    const far = members().filter(e => e.position.distanceTo(bot.entity.position) > 6);
    if (far.length) {
      // wait for them; give up on one that stays far away
      ctx.progress(`waiting for ${far.length} ${kind} to catch up`);
      waits++;
      await sleep(1500, ctx.signal);
      for (const e of far) {
        const d = e.position.distanceTo(bot.entity.position);
        if (d > 10) { lost.set(e.id, (lost.get(e.id) ?? 0) + 1); if ((lost.get(e.id) ?? 0) >= 4) group.delete(e.id); }
      }
      // step back toward a lost one so it sees the food again
      const worst = far.sort((a, b) => b.position.distanceTo(bot.entity.position) - a.position.distanceTo(bot.entity.position))[0];
      if (worst && group.has(worst.id) && worst.position.distanceTo(bot.entity.position) > 8) {
        try { await gotoGoal(ctx, new goals.GoalNear(worst.position.x, worst.position.y, worst.position.z, 4), { label: `back to a ${kind}`, stuckMs: 5000 }); } catch (err) { if (ctx.signal.aborted) throw err; }
      }
      if (!group.size) break;
      continue;
    }
    // a short leg toward the destination (a few blocks), so the group keeps up
    ctx.progress(`leading ${group.size} ${kind} to ${fmtPos(dest)}`);
    const goal = new goals.GoalNear(dest.x, dest.y, dest.z, 1);
    const leg = gotoGoal(ctx, goal, { label: `leading ${kind} to ${fmtPos(dest)}`, stuckMs: 10_000 });
    const start = bot.entity.position.clone();
    // End the distance check even if a short leg finishes without walking four blocks.
    const monitor = new AbortController();
    const legDone = await Promise.race([
      leg.then(() => true, err => { if (ctx.signal.aborted) throw err; return err as Error; }),
      (async () => { while (bot.entity.position.distanceTo(start) < 4) await sleep(150, monitor.signal); return false; })(),
    ]).finally(() => monitor.abort());
    if (legDone === false) { (bot as any).pathfinder.setGoal(null); await leg.catch(() => {}); }
    else if (legDone instanceof Error) throw new ActionError(`could not walk to ${fmtPos(dest)}: ${legDone.message}`);
  }
  // at the spot: animals stop about 2 blocks short of whoever holds the food, so step on past the spot (away from
  // where they come from) to draw them onto it, then keep holding the food until they have come all the way
  await hold();
  const ms = members();
  if (ms.length) {
    const c = ms.reduce((a, e) => a.plus(e.position), new Vec3(0, 0, 0)).scaled(1 / ms.length);
    const dir = dest.offset(0.5, 0, 0.5).minus(c); dir.y = 0;
    const len = Math.hypot(dir.x, dir.z);
    if (len > 0.5) {
      for (const k of [2, 1]) {
        const t = dest.offset(Math.round(dir.x / len * k), 0, Math.round(dir.z / len * k));
        const free = (q: Vec3) => bot.blockAt(q)?.boundingBox === 'empty' && bot.blockAt(q.offset(0, 1, 0))?.boundingBox === 'empty' && bot.blockAt(q.offset(0, -1, 0))?.boundingBox === 'block';
        if (!free(t)) continue;
        try { await gotoGoal(ctx, new goals.GoalBlock(t.x, t.y, t.z), { label: 'past the spot', stuckMs: 4000 }); break; } catch (err) { if (ctx.signal.aborted) throw err; }
      }
    }
  }
  await hold();
  const R = 2.5;
  for (let t = 0; t < 20 && members().some(e => e.position.distanceTo(dest.offset(0.5, 0, 0.5)) > 1.8); t++) { ctx.check(); ctx.progress(`waiting for the ${kind} to come close`); await sleep(750, ctx.signal); }
  ctx.check();
  // Walking straight back through the flock can push an animal into the gate.
  // Move to the less crowded side first, keeping the detour on clear floor.
  const center = dest.offset(0.5, 0, 0.5);
  const me = bot.entity.position.floored();
  const gate = args.gate && bot.blockAt(new Vec3(args.gate.x, args.gate.y, args.gate.z));
  let returnSpot: Vec3 | undefined;
  if (gate && me.distanceTo(dest) <= 3 && members().length) {
    const alongX = Math.abs(gate.position.x - dest.x) >= Math.abs(gate.position.z - dest.z);
    const side = (n: number) => me.offset(alongX ? 0 : n, 0, alongX ? n : 0);
    const clear = (p: Vec3) => bot.blockAt(p)?.name === 'air' && bot.blockAt(p.offset(0, 1, 0))?.name === 'air'
      && bot.blockAt(p.offset(0, -1, 0))?.boundingBox === 'block';
    const clearance = (p: Vec3) => Math.min(...members().map(e => e.position.distanceTo(p.offset(0.5, 0, 0.5))));
    const spot = [-1, 1].filter(n => clear(side(n)) && clear(side(2 * n))).map(n => side(2 * n))
      .sort((a, b) => clearance(b) - clearance(a))[0];
    if (spot) {
      try {
        await gotoGoal(ctx, new goals.GoalBlock(spot.x, spot.y, spot.z), { label: 'drawing the herd away from the gate', stuckMs: 4000 });
        await sleep(1800, ctx.signal);
        // Return along the back fence before heading to the gate. A diagonal
        // from the food corner cuts through the sheep that just followed us.
        const n = alongX ? Math.sign(me.z - spot.z) : Math.sign(me.x - spot.x);
        if (clear(me) && clear(side(n)) && clear(side(2 * n))) returnSpot = side(2 * n);
      } catch { ctx.check(); }
    }
  }
  ctx.check();
  await emptyHand(bot);
  await sleep(500, ctx.signal);
  if (returnSpot) {
    try {
      await gotoGoal(ctx, new goals.GoalBlock(returnSpot.x, returnSpot.y, returnSpot.z), { label: 'around the herd', stuckMs: 4000 });
    } catch { ctx.check(); }
  }
  const near = members().filter(e => e.position.distanceTo(center) <= R + 0.5).length;
  const total = animalsOf(bot, kind, center, R + 0.5).length;
  const left = members().filter(e => e.position.distanceTo(center) > R + 0.5).map(e => fmtPos(e.position));
  const parts = [`led ${near}/${group.size} ${kind} to ${fmtPos(dest)} (${total} ${kind} within ${R + 0.5} blocks of it now)`];
  if (left.length) parts.push(`still outside: ${left.join(' ')}`);
  if (pool.length - group.size > 0) parts.push(`${pool.length - group.size} other ${kind} within 40 blocks did not come`);
  if (waits) parts.push(`waited ${waits}× for stragglers`);
  if (stalled) parts.push(stalled);
  parts.push(`${food} put away so they stay; walk out through the gate and close it (use on the gate)`);
  return parts.join('; ');
}
