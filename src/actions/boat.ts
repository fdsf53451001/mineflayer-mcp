import { Vec3 } from 'vec3';
import type { Bot } from 'mineflayer';
import { sleep } from '../util/log.ts';
import { ActionError, type ActionContext } from './runtime.ts';
import { fmtPos } from '../perception/world.ts';
import { goals, gotoGoal } from './movement.ts';
import { bestWeapon } from './life.ts';

const BOAT = /(_boat|_raft)$/;
const SPEED = 0.4;          // blocks per tick: what a rowed boat does on open water (8 m/s)
const CELL = 2;             // the route is planned on a grid of 2x2 columns
const REACH = 40;           // cells planned ahead in each direction

// Can a boat (1.4 wide) float with its middle on this column? Water at `y`, nothing above it, for it and its neighbours.
function floats(bot: Bot, x: number, y: number, z: number): boolean {
  for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
    const w = bot.blockAt(new Vec3(x + dx, y, z + dz), false), a = bot.blockAt(new Vec3(x + dx, y + 1, z + dz), false);
    if (!w || !a || !/^(water|seagrass|tall_seagrass|kelp|kelp_plant)$/.test(w.name) || a.boundingBox !== 'empty' || a.name !== 'air') return false;
  }
  return true;
}

// Over the water that is loaded, the way to the spot nearest to the target (breadth first).
export function waterRoute(ok: (x: number, z: number) => boolean, from: { x: number; z: number }, to: { x: number; z: number }): { x: number; z: number }[] {
  const key = (i: number, j: number) => i * 1000 + j;
  const at = (i: number, j: number) => ({ x: Math.floor(from.x) + i * CELL, z: Math.floor(from.z) + j * CELL });
  const far = (i: number, j: number) => { const p = at(i, j); return Math.hypot(p.x - to.x, p.z - to.z); };
  const came = new Map<number, [number, number] | null>([[key(0, 0), null]]);
  let edge: [number, number][] = [[0, 0]], best: [number, number] = [0, 0];
  while (edge.length) {
    const next: [number, number][] = [];
    for (const [i, j] of edge) {
      if (far(i, j) < far(...best)) best = [i, j];
      for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
        const a = i + di, b = j + dj;
        if (Math.abs(a) > REACH || Math.abs(b) > REACH || came.has(key(a, b))) continue;
        const p = at(a, b);
        if (!ok(p.x, p.z) || (di && dj && (!ok(at(a, j).x, at(a, j).z) || !ok(at(i, b).x, at(i, b).z)))) continue;
        came.set(key(a, b), [i, j]); next.push([a, b]);
      }
    }
    edge = next;
  }
  const way: { x: number; z: number }[] = [];
  for (let c: [number, number] | null = best; c; c = came.get(key(...c)) ?? null) way.unshift(at(...c));
  return way;
}

async function board(ctx: ActionContext): Promise<any> {
  const { bot } = ctx;
  const me = () => bot.entity.position;
  const near = () => Object.values(bot.entities).filter(e => BOAT.test(e.name ?? '') && e.position.distanceTo(me()) < 6)
    .sort((a, b) => a.position.distanceTo(me()) - b.position.distanceTo(me()))[0];
  let boat = near();
  if (!boat) {
    const item = bot.inventory.items().find(i => BOAT.test(i.name) && !i.name.includes('chest'));
    if (!item) throw new ActionError('no boat', 'craft one first (oak_boat, dark_oak_boat, …: 5 planks of one wood)', 'MISSING_RESOURCE');
    const y0 = Math.floor(me().y);
    const spots = bot.findBlocks({ matching: bot.registry.blocksByName.water.id, maxDistance: 32, count: 4000 })
      .filter(p => p.y <= y0 + 1 && floats(bot, p.x, p.y, p.z)).sort((a, b) => a.distanceTo(me()) - b.distanceTo(me()));
    if (!spots.length) throw new ActionError('no open water within 32 blocks', 'walk to a shore first', 'NO_PATH');
    const spot = spots[0], top = spot.offset(0.5, 0.9, 0.5);
    if (me().offset(0, 1.62, 0).distanceTo(top) > 4) await gotoGoal(ctx, new goals.GoalNear(spot.x, spot.y + 1, spot.z, 3), { label: 'to the water' });
    await bot.equip(item, 'hand');
    await bot.lookAt(top, true);
    await sleep(150, ctx.signal);
    bot.activateItem();
    for (let i = 0; i < 20 && !boat; i++) { await sleep(100, ctx.signal); boat = near(); }
    if (!boat) throw new ActionError('the boat could not be put on the water from here', `stand at the shore, within 4 blocks of ${fmtPos(spot)}, and sail again`);
  }
  for (let i = 0; i < 4 && !(bot as any).vehicle; i++) {
    await bot.lookAt(boat.position.offset(0, 0.3, 0), true);
    bot.mount(boat);
    for (let k = 0; k < 8 && !(bot as any).vehicle; k++) await sleep(100, ctx.signal);
  }
  if (!(bot as any).vehicle) throw new ActionError('could not get into the boat', 'come nearer to it and sail again');
  return (bot as any).vehicle;
}

async function leaveBoat(ctx: ActionContext, boat: any) {
  const { bot } = ctx, c = (bot as any)._client;
  c.write('steer_boat', { leftPaddle: false, rightPaddle: false });
  for (let i = 0; i < 10 && (bot as any).vehicle; i++) {
    c.write('player_input', { inputs: { shift: true } });
    await sleep(100);
  }
  c.write('player_input', { inputs: {} });
  await sleep(300);
  // a few hits break it, and it is good for the next water (bare hands are too weak for that)
  const weapon = bestWeapon(bot);
  if (weapon) await bot.equip(weapon, 'hand').catch(() => {});
  if (boat.isValid && boat.position.distanceTo(bot.entity.position) < 4) {
    for (let i = 0; i < 6 && boat.isValid; i++) { await sleep(600); bot.attack(boat); }
    await sleep(700);
  }
}

// Row a boat towards x,z as far as the water goes that way.
export async function sail(ctx: ActionContext, args: { x: number; z: number }): Promise<string> {
  const { bot } = ctx, c = (bot as any)._client;
  if (typeof args.x !== 'number' || typeof args.z !== 'number') throw new ActionError('sail needs x and z');
  const start = bot.entity.position.clone();
  const boat = (bot as any).vehicle ?? await board(ctx);
  await sleep(300, ctx.signal);
  let pos: Vec3 = boat.position.clone();
  const left = () => Math.hypot(args.x - pos.x, args.z - pos.z);
  // the server puts the boat back where a move was not possible
  const corrected = (p: any) => { pos = new Vec3(p.x, p.y, p.z); };
  c.on('vehicle_move', corrected);
  const deadline = Date.now() + 105_000;
  const water = Math.floor(pos.y);
  let why = 'arrived';
  try {
    let way: { x: number; z: number }[] = [], planned = 0;
    let best = left(), bestAt = Date.now();
    for (let tick = Date.now(); left() > 3; tick += 50) {
      ctx.check();
      if (!(bot as any).vehicle) throw new ActionError('fell out of the boat');
      if (Date.now() > deadline) { why = 'time'; break; }
      if (left() < best - 2) { best = left(); bestAt = Date.now(); }
      if (!way.length || Date.now() - planned > 4000) {
        const seen = new Map<number, boolean>();
        const ok = (x: number, z: number) => { const k = x * 1e6 + z; let v = seen.get(k); if (v == null) seen.set(k, v = floats(bot, x, water, z)); return v; };
        way = waterRoute(ok, pos, args); planned = Date.now();
        way.shift();
        if (!way.length || Date.now() - bestAt > 25_000) { why = 'shore'; break; }
        ctx.progress(`rowing, ${Math.round(left())}m left`);
      }
      const to = way[0], dx = to.x + 0.5 - pos.x, dz = to.z + 0.5 - pos.z, d = Math.hypot(dx, dz);
      if (d < 0.6) { way.shift(); continue; }
      const step = Math.min(SPEED, d);
      pos = pos.offset(dx / d * step, 0, dz / d * step);
      const yaw = Math.atan2(-dx, dz) * 180 / Math.PI;
      c.write('player_input', { inputs: { forward: true } });
      c.write('steer_boat', { leftPaddle: true, rightPaddle: true });
      c.write('vehicle_move', { x: pos.x, y: pos.y, z: pos.z, yaw, pitch: 0, onGround: false });
      boat.position.update(pos);
      bot.entity.position.update(pos);
      await sleep(Math.max(1, tick + 50 - Date.now()), ctx.signal);
    }
  } finally {
    c.removeListener('vehicle_move', corrected);
    if (why === 'arrived' || why === 'shore' || !ctx.signal.aborted) c.write('steer_boat', { leftPaddle: false, rightPaddle: false });
  }
  const gone = Math.round(pos.distanceTo(start));
  if (why === 'time') return `rowed ${gone}m to ${fmtPos(pos)}, ${Math.round(left())}m left; still sitting in the boat: call sail again to go on`;
  await leaveBoat(ctx, boat);
  return why === 'shore' ? `rowed ${gone}m to ${fmtPos(bot.entity.position)}: the water ends here, ${Math.round(left())}m left; got out${boat.isValid ? ', the boat is still on the water' : ' and took the boat along'}`
    : `rowed ${gone}m, arrived at ${fmtPos(bot.entity.position)}; got out of the boat`;
}
