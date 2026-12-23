// Using what is in the hand on nothing in particular (throwing, charging), and shooting. The `use` action is for a block.
import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { ActionError, type ActionContext } from './runtime.ts';
import { countItem, fmtPos, resolveItemName } from '../perception/world.ts';
import { dirTo } from '../body/body.ts';
import { sleep, waitFor } from '../util/log.ts';
import { goals, gotoGoal } from './movement.ts';

async function hold(bot: Bot, name: string): Promise<boolean> {
  const it = bot.inventory.items().find(i => i.name === name);
  if (!it && bot.inventory.slots[45]?.name === name) return true;
  if (!it) throw new ActionError(`no ${name} in the inventory`, undefined, 'MISSING_RESOURCE');
  await bot.equip(it, 'hand');
  return false;
}

// Right-click with an item in the air: throw an eye of ender, an ender pearl, a snowball, a potion; hold a shield up.
// What the thrown thing did is the result: an eye of ender flies toward the stronghold, a pearl takes you with it.
export async function useItem(ctx: ActionContext, args: { item: string; toward?: { x: number; y: number; z: number }; seconds?: number; on?: string; count?: number }): Promise<string> {
  const { bot } = ctx;
  const item = resolveItemName(bot, args.item);
  if (!item) throw new ActionError(`unknown item "${args.item}"`);
  if (args.on) return useOnEntity(ctx, item, args.on, Math.min(Math.max(args.count ?? 1, 1), 64));
  const other = await hold(bot, item);
  const from = bot.entity.position.clone();
  if (args.toward) await bot.lookAt(new Vec3(args.toward.x + 0.5, args.toward.y + 0.5, args.toward.z + 0.5), true);
  const before = countItem(bot, item);
  // the first thing that appears next to us after the click is what we threw
  let thrown: any = null;
  const onSpawn = (e: any) => { if (!thrown && e.type !== 'player' && e.name !== 'item' && e.position.distanceTo(bot.entity.position) < 4) thrown = e; };
  bot.on('entitySpawn', onSpawn);
  try {
    ctx.check();
    bot.activateItem(other);
    const holdMs = Math.min(Math.max(args.seconds ?? 0, 0), 30) * 1000;
    if (holdMs) await sleep(holdMs, ctx.signal);
    await waitFor(() => !!thrown || countItem(bot, item) < before, 800);
    bot.deactivateItem();
    if (!thrown) await waitFor(() => !!thrown, 400);
  } finally { bot.removeListener('entitySpawn', onSpawn); try { bot.deactivateItem(); } catch { /* ignore */ } }
  const used = before - countItem(bot, item);
  if (!thrown) {
    const moved = bot.entity.position.distanceTo(from);
    return `used ${item}${used > 0 ? ` (${used} consumed)` : ''}: nothing was thrown${moved > 1 ? `; you moved ${Math.round(moved)}m to ${fmtPos(bot.entity.position)}` : ''}`;
  }
  // follow it until it is gone or stops (an eye of ender hovers after ~12 blocks, then drops or breaks)
  const start = thrown.position.clone();
  let last = start.clone(), still = 0;
  const end = Date.now() + 6000;
  while (Date.now() < end && thrown.isValid !== false && still < 6) {
    ctx.check();
    await sleep(100, ctx.signal);
    const p = thrown.position;
    still = Math.hypot(p.x - last.x, p.z - last.z) < 0.02 ? still + 1 : 0;
    last = p.clone();
  }
  const dx = last.x - start.x, dz = last.z - start.z, run = Math.hypot(dx, dz);
  let text = `threw ${item} (${thrown.name}) from ${fmtPos(start)}: it went ${run.toFixed(1)}m horizontally to ${fmtPos(last)}`;
  if (run > 0.5) {
    // far points on the same line, to walk toward and to cross with a second throw
    const ux = dx / run, uz = dz / run, at = (d: number) => `(${Math.round(start.x + ux * d)},${Math.round(start.z + uz * d)})`;
    text += `, heading ${dirTo(bot, last)} (direction x ${ux.toFixed(3)}, z ${uz.toFixed(3)}); on that line: 100m → x,z ${at(100)}, 500m → ${at(500)}, 1000m → ${at(1000)}`;
    if (item === 'ender_eye') text += `. It ${last.y > start.y + 0.5 ? 'rose: the stronghold is farther along this line' : 'sank: the stronghold is below, close by'}`;
  }
  await sleep(600, ctx.signal).catch(() => {});
  const moved = bot.entity.position.distanceTo(from);
  if (moved > 2) text += `; you are now at ${fmtPos(bot.entity.position)}`;
  return text;
}

// Right-click a mob with the item in hand, `count` times: hand gold to a piglin, feed or shear an animal.
// A mob that does not take it now (a piglin still looking at its last ingot) is tried again; so are the others nearby.
async function useOnEntity(ctx: ActionContext, item: string, on: string, count: number): Promise<string> {
  const { bot } = ctx;
  const t = on.toLowerCase().trim();
  const near = () => Object.values(bot.entities).filter((e: any) => e !== bot.entity && e.isValid !== false && e.name === t)
    .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position)) as any[];
  if (!near().length) throw new ActionError(`no ${on} in sight`);
  let used = 0, idle = 0, last: any = null;
  while (used < count && countItem(bot, item) > 0) {
    ctx.check();
    const list = near();
    if (!list.length) break;
    if (list[0].position.distanceTo(bot.entity.position) > 3.5) {
      if (list[0].position.distanceTo(bot.entity.position) > 24) break;
      await gotoGoal(ctx, new goals.GoalNear(list[0].position.x, list[0].position.y, list[0].position.z, 2), { label: `to the ${t}`, stuckMs: 6000 });
      continue;
    }
    let took = false;
    for (const e of list.filter(e => e.position.distanceTo(bot.entity.position) <= 3.5)) {
      await hold(bot, item);
      const before = countItem(bot, item);
      await bot.lookAt(e.position.offset(0, (e.height ?? 1) * 0.6, 0), true);
      bot.useOn(e);
      if (await waitFor(() => countItem(bot, item) < before, 500)) { used += before - countItem(bot, item); took = true; idle = 0; last = e; break; }
    }
    if (took) { ctx.progress(`${used}/${count} ${item} used on ${t}`); continue; }
    if (++idle > 12) break;   // ~12 s with nothing taken
    await sleep(600, ctx.signal);
  }
  if (!used) { const e = near()[0]; throw new ActionError(`the ${t} did not take the ${item}${e ? ` (nearest at ${fmtPos(e.position)}, ${e.position.distanceTo(bot.entity.position).toFixed(1)}m, metadata ${JSON.stringify(e.metadata)?.slice(0, 300)})` : ''}`, 'it may be busy, a baby, or not interested in this item'); }
  return `used ${used} ${item} on ${t}${last?.isValid !== false && last ? ` (it is at ${fmtPos(last.position)})` : ''}${used < count ? ` (stopped: ${countItem(bot, item) ? `no ${t} took more` : `no ${item} left`})` : ''}`;
}

// An arrow's flight from a full draw, in the upright plane of the shot: each tick it moves, then loses 1% of its
// speed and 0.05 of its upward speed. One [distance along the ground, height] per tick.
function arc(pitch: number, ticks = 160): [number, number][] {
  let x = 0, y = 0, vx = 3 * Math.cos(pitch), vy = 3 * Math.sin(pitch);
  const out: [number, number][] = [[0, 0]];
  for (let i = 0; i < ticks; i++) { x += vx; y += vy; vx *= 0.99; vy = vy * 0.99 - 0.05; out.push([x, y]); }
  return out;
}
// where that flight is d along the ground: its height and the tick (null when it never gets that far)
function arcAt(path: [number, number][], d: number): { y: number; tick: number } | null {
  for (let i = 1; i < path.length; i++) if (path[i][0] >= d) {
    const [x0, y0] = path[i - 1], [x1, y1] = path[i], f = (d - x0) / (x1 - x0);
    return { y: y0 + (y1 - y0) * f, tick: i - 1 + f };
  }
  return null;
}
// The pitches that carry an arrow through a point d away and h up: the flat one first, then the lob (if any).
function pitches(d: number, h: number): number[] {
  const f = (p: number) => arcAt(arc(p), d)?.y ?? null;
  const out: number[] = [], step = Math.PI / 360;
  let p0 = -Math.PI / 3, f0 = f(p0);
  for (let p = p0 + step; p < Math.PI / 2 - 0.01; p += step) {
    const f1 = f(p);
    if (f0 != null && f1 != null && (f0 < h) !== (f1 < h)) {
      let lo = p0, hi = p; const up = f0 < h;
      for (let i = 0; i < 24; i++) { const m = (lo + hi) / 2, fm = f(m); if (fm != null && (fm < h) === up) lo = m; else hi = m; }
      out.push((lo + hi) / 2);
    }
    p0 = p; f0 = f1;
  }
  return out;
}

// Shoot a bow at the nearest entity of a type until it is gone or the arrows run out. The arrow goes by the flat
// arc when nothing is in its way, by the lob when something is (a target on top of a pillar, seen from below);
// where an arrow at a still target came down corrects the next one.
export async function shoot(ctx: ActionContext, args: { target: string; shots?: number; lob?: boolean; dry_run?: boolean }): Promise<string> {
  const { bot } = ctx;
  const t = args.target.toLowerCase().trim();
  if (!countItem(bot, 'bow')) throw new ActionError('no bow in the inventory', 'craft a bow (3 sticks + 3 string)', 'MISSING_TOOL');
  const arrows = () => bot.inventory.items().filter(i => i.name.endsWith('arrow')).reduce((n, i) => n + i.count, 0);
  if (!arrows()) throw new ActionError('no arrows in the inventory', 'craft arrows (flint + stick + feather)', 'MISSING_RESOURCE');
  // "x,y,z": a point in the world (a button, a target block, a place to try the aim on) instead of an entity
  const xyz = /^\s*(-?\d+(?:\.\d+)?)[ ,]+(-?\d+(?:\.\d+)?)[ ,]+(-?\d+(?:\.\d+)?)\s*$/.exec(t);
  const point: any = xyz && { name: 'point', position: new Vec3(Number(xyz[1]) + 0.5, Number(xyz[2]), Number(xyz[3]) + 0.5), height: 1, isValid: true };
  // something stands at that point (a crystal, an animal): that is what is meant, and the shooting ends when it is gone
  const there: any = point && Object.values(bot.entities).filter((e: any) => e !== bot.entity && e.isValid !== false && e.type !== 'player' && !/^(item|arrow|spectral_arrow|experience_orb)$/.test(e.name ?? ''))
    // (in its box, or in the block under it)
    .map((e: any) => ({ e, d: e.position.distanceTo(point.position), w: (e.width ?? 0.6) / 2 + 0.5, dy: point.position.y + 0.5 - e.position.y, p: e.position }))
    .filter(x => Math.abs(x.p.x - point.position.x) <= x.w && Math.abs(x.p.z - point.position.z) <= x.w && x.dy >= -1 && x.dy <= (x.e.height ?? 1) + 0.5).sort((a, b) => a.d - b.d)[0]?.e;
  const landings: number[] = [];        // how far from the middle of a still target each watched arrow came down
  const pick = () => there ? (there.isValid !== false ? there : null) : point ?? Object.values(bot.entities).filter((e: any) => e !== bot.entity && e.isValid !== false && (e.name === t || e.username?.toLowerCase() === t))
    .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0] as any;
  let target = pick();
  if (!target) throw new ActionError(`no ${args.target} in sight`);
  const what = `${there ? 'the ' : ''}${target.name} at ${fmtPos(target.position)}`;
  await hold(bot, 'bow');
  const max = Math.min(args.shots ?? 5, 30);
  const from = () => bot.entity.position.offset(0, ((bot.entity as any).eyeHeight ?? 1.62) - 0.1, 0);
  let fix = new Vec3(0, 0, 0);          // how far arrows came down from where their flight was reckoned to end
  const offs: Vec3[] = [];
  const where: string[] = [];
  // the flight to a point: the first arc with nothing in its way
  type Flight = { pitch: number; path: [number, number][]; o: Vec3; hx: number; hz: number; d: number; ticks: number; lob: boolean; at: (x: number, y: number) => Vec3 };
  const plan = (goal: Vec3, flatOnly = false): Flight | { blocker: any; blockers: any[]; reach: boolean } => {
    const o = from(), dx = goal.x - o.x, dz = goal.z - o.z, d = Math.hypot(dx, dz), hx = dx / d, hz = dz / d;
    let blockers: any[] = [];   // everything on the first arc, in the order of the flight
    const all = pitches(d, goal.y - o.y).filter(p => !flatOnly || p === pitches(d, goal.y - o.y)[0]);
    for (const pitch of all) {
      const path = arc(pitch);
      const at = (x: number, y: number) => new Vec3(o.x + hx * x, o.y + y, o.z + hz * x);
      const hits = new Map<string, any>();
      scan: for (let i = 1; i < path.length && path[i - 1][0] < d - 1.2; i++) {
        const [x0, y0] = path[i - 1], [x1, y1] = path[i], n = Math.ceil(Math.hypot(x1 - x0, y1 - y0) / 0.4);
        for (let k = 1; k <= n; k++) {
          const x = x0 + (x1 - x0) * k / n;
          if (x >= d - 1.2) break scan;
          // an arrow is half a block wide and high: the edge of a loophole or of a rim stops it where a line passes
          const c = at(x, y0 + (y1 - y0) * k / n);
          for (const [ox, oy, oz] of [[0, 0, 0], [-0.25, 0, -0.25], [0.25, 0, -0.25], [-0.25, 0, 0.25], [0.25, 0, 0.25], [-0.25, 0.5, -0.25], [0.25, 0.5, -0.25], [-0.25, 0.5, 0.25], [0.25, 0.5, 0.25]]) {
            const b = bot.blockAt(c.offset(ox, oy, oz));
            if (b && b.boundingBox === 'block') hits.set(b.position.toString(), b);
          }
        }
      }
      if (!hits.size) return { pitch, path, o, hx, hz, d, ticks: arcAt(path, d)!.tick, lob: pitch !== all[0], at };
      if (!blockers.length) blockers = [...hits.values()];
    }
    return { blocker: blockers[0] ?? null, blockers, reach: all.length > 0 };
  };
  let shot = 0, lobs = 0;
  while (shot < max && arrows()) {
    ctx.check();
    target = pick();
    if (!target) break;
    const d = target.position.distanceTo(bot.entity.position);
    if (d > 80) throw new ActionError(`${args.target} is ${Math.round(d)}m away, out of bow range`, 'move within 60 blocks');
    const still = !target.velocity || target.velocity.norm() < 0.02;
    const aim = () => {
      // a lob comes down steeply and far less surely than a flat shot: before one, try the flat shot at the upper
      // part of the target too, which shows over an edge that hides its middle (a crystal on a pillar, seen from below)
      const h = target.height ?? 1;
      const mid = target.position.offset(0, h * 0.5, 0).minus(fix);
      let first = plan(mid, true);
      if (!('pitch' in first) && h >= 1) { const top = plan(target.position.offset(0, h * 0.85, 0).minus(fix), true); if ('pitch' in top) first = top; }
      // (a lob only when asked for: it lands metres off, enough for a crowd or a big body, not for a small thing)
      if (!('pitch' in first) && args.lob) { const high = plan(mid); if ('pitch' in high) first = high; }
      // a moving target is led by the time of the flight
      return 'pitch' in first && !still ? plan(mid.plus(target.velocity.scaled(first.ticks))) : first;
    };
    const first = aim();
    if (args.dry_run) {
      const deg = (r: number) => `${(r * 180 / Math.PI).toFixed(0)}°`;
      if ('pitch' in first) return `dry run: ${first.lob ? 'a lob' : 'a flat shot'} from here reaches the ${t} at ${fmtPos(target.position)} ${Math.round(d)}m away (${deg(first.pitch)} up, ${first.ticks} ticks of flight); nothing shot`;
      const high = plan(target.position.offset(0, (target.height ?? 1) * 0.5, 0));
      return `dry run: no flat shot from here at the ${t} at ${fmtPos(target.position)} ${Math.round(d)}m away: ` + (first.blockers.length ? `in the way, in the order of the flight: ${first.blockers.slice(0, 16).map(b => `${b.name} ${fmtPos(b.position)}`).join(', ')}${first.blockers.length > 16 ? ` and ${first.blockers.length - 16} more` : ''}` : 'out of reach')
        + ('pitch' in high ? `; a lob (${deg(high.pitch)} up) would clear it, but lands metres off` : '; no lob clears it either') + '; nothing shot';
    }
    if (!('pitch' in first)) {
      if (shot) break;
      throw new ActionError(first.reach ? `no clear flight to the ${t} at ${fmtPos(target.position)}: ${first.blocker.name} at ${fmtPos(first.blocker.position)} is in the way of every arc`
        : `the ${t} at ${fmtPos(target.position)} is beyond what an arrow from here reaches`,
        'stand where nothing stands between; for a target on a pillar, farther back, so that the arrow comes in over the rim (dry_run=true tells without spending an arrow); lob=true shoots high over what is in the way, metres off');
    }
    ctx.progress(`shooting ${target.name} ${Math.round(d)}m away (${shot}/${max} arrows)`);
    let flown: any = first, mine: any = null;
    const onSpawn = (e: any) => { if (!mine && /arrow$/.test(e.name ?? '') && e.position.distanceTo(from()) < 4) { mine = e; e.own = true; } };
    bot.activateItem();
    try {
      // a full draw takes 1s; keep the aim on it meanwhile
      const until = Date.now() + 1150;
      while (Date.now() < until) {
        ctx.check();
        if (target.isValid === false) break;
        const a = aim();
        if ('pitch' in a) {
          flown = a;
          const c = Math.cos(a.pitch) * 10;
          await bot.lookAt(new Vec3(a.o.x + a.hx * c, a.o.y + 0.1 + Math.sin(a.pitch) * 10, a.o.z + a.hz * c), true);
        }
        await sleep(50, ctx.signal);
      }
      bot.on('entitySpawn', onSpawn);
    } finally { bot.deactivateItem(); }
    shot++; if (flown.lob) lobs++;
    try {
      if (!still) { await sleep(500, ctx.signal); continue; }
      // a still target: watch the arrow down, and take where it landed against where it was reckoned to
      const t0 = Date.now(), flight = flown.ticks * 50;
      let last: Vec3 | null = null, moved = t0, landed: Vec3 | null = null;
      while (Date.now() - t0 < flight + 3500) {
        ctx.check();
        await sleep(100, ctx.signal);
        if (target.isValid === false) break;
        if (!mine) { if (Date.now() - t0 > flight + 800) break; continue; }
        if (mine.isValid === false) break;
        if (!last || mine.position.distanceTo(last) > 0.05) { last = mine.position.clone(); moved = Date.now(); }
        else if (Date.now() - moved > 1400 && Date.now() - t0 > flight * 0.5) { landed = last; break; }
      }
      if (landed && target.isValid !== false) {
        // where the reckoned flight passes the height it landed at, nearest to where it landed
        let best: Vec3 | null = null;
        for (let i = 1; i < flown.path.length; i++) {
          const [x0, y0] = flown.path[i - 1], [x1, y1] = flown.path[i], ly = landed.y - flown.o.y;
          if ((y0 - ly) * (y1 - ly) > 0) continue;
          const f = y1 === y0 ? 0 : (ly - y0) / (y1 - y0), p = flown.at(x0 + (x1 - x0) * f, ly);
          if (!best || p.distanceTo(landed) < best.distanceTo(landed)) best = p;
        }
        const aimed = target.position.offset(0, (target.height ?? 1) * 0.5, 0), miss = landed.minus(aimed);
        landings.push(landed.distanceTo(aimed));
        // the miss as the shooter sees it: beyond or short of the target, right or left of it, above or below
        const u = aimed.minus(flown.o); u.y = 0; const ul = Math.max(u.norm(), 1e-6), ux = u.x / ul, uz = u.z / ul;
        const along = miss.x * ux + miss.z * uz, side = miss.x * -uz + miss.z * ux;
        const part = (v: number, pos: string, neg: string) => Math.abs(v) < 0.25 ? '' : `${Math.abs(v).toFixed(1)} ${v > 0 ? pos : neg}`;
        where.push(`${fmtPos(landed.floored())}: ` + ([part(miss.y, 'above', 'below'), part(side, 'right', 'left'), part(along, 'beyond', 'short')].filter(Boolean).join(', ') || 'on the point'));
        const off = best ? landed.minus(best) : null;
        // each arrow shows the same thing, how far the reckoning is off for this shot: the correction is their
        // mean, not their sum (summing them overshoots from the third arrow on)
        if (off && off.norm() < 10) { offs.push(off); fix = offs.reduce((a, b) => a.plus(b), new Vec3(0, 0, 0)).scaled(1 / offs.length); }
      }
    } finally { bot.removeListener('entitySpawn', onSpawn); }
  }
  const left = pick();
  const fell = landings.length ? `; arrows seen to land ${landings.map(n => n.toFixed(1)).join(', ')} m from its middle (at ${where.join('; ')})` : (shot ? '; no arrow was seen to land (too far to be shown, a moving target, or it flew on)' : '');
  if (there) return `shot ${shot} arrow${shot === 1 ? '' : 's'} at ${what}${there.isValid === false ? ': it is gone' : `${fell}: it is still there`}; ${arrows()} arrows left`;
  if (point) return `shot ${shot} arrow${shot === 1 ? '' : 's'}${lobs ? ` (${lobs} lobbed)` : ''} at the point ${fmtPos(point.position)}${fell}; ${arrows()} arrows left`;
  return `shot ${shot} arrow${shot === 1 ? '' : 's'}${lobs ? ` (${lobs} lobbed over what stands in the way)` : ''} at ${what}${fell}: ` + (left ? `a ${t} is still there at ${fmtPos(left.position)} ${Math.round(left.position.distanceTo(bot.entity.position))}m away${left.health ? `, hp ${left.health}` : ''}` : `no ${t} left in sight`) + `; ${arrows()} arrows left`;
}
