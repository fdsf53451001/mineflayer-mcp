import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { ActionError, type ActionContext } from './runtime.ts';
import { penCheck } from '../perception/room.ts';
import { goals, gotoGoal } from './movement.ts';
import { isReplaceable } from './build.ts';
import { countItem, fmtPos, resolveItemName } from '../perception/world.ts';
import { sleep, waitFor } from '../util/log.ts';

export const CROP_MAX_AGE: Record<string, number> = { wheat: 7, carrots: 7, potatoes: 7, beetroots: 3, nether_wart: 3 };
export const SEED_FOR: Record<string, string> = { wheat: 'wheat_seeds', carrots: 'carrot', potatoes: 'potato', beetroots: 'beetroot_seeds', nether_wart: 'nether_wart' };
const CROP_FOR_SEED: Record<string, string> = Object.fromEntries(Object.entries(SEED_FOR).map(([c, s]) => [s, c]));

export function isMatureCrop(block: any): boolean {
  const max = CROP_MAX_AGE[block?.name];
  if (max === undefined) return true;
  return Number((block.getProperties() as any).age ?? 0) >= max;
}

function stateText(b: any): string {
  if (!b) return 'unloaded';
  const p = b.getProperties?.() ?? {};
  const keys = Object.keys(p).filter(k => k !== 'waterlogged');
  return keys.length ? `${b.name}[${keys.map(k => `${k}=${p[k]}`).join(',')}]` : b.name;
}

async function reach(ctx: ActionContext, p: Vec3) {
  const { bot } = ctx;
  if (bot.entity.position.offset(0, 1.62, 0).distanceTo(p.offset(0.5, 0.5, 0.5)) <= 4.2) return;
  await gotoGoal(ctx, new goals.GoalNear(p.x, p.y, p.z, 2.5), { label: `near ${fmtPos(p)}`, stuckMs: 8000 });
}

async function hold(bot: Bot, item: string) {
  const it = bot.inventory.items().find(i => i.name === item);
  if (!it) throw new ActionError(`no ${item} in inventory`);
  if (bot.heldItem?.type !== it.type) { await bot.equip(it, 'hand'); await bot.waitForTicks(3); }
}

// Pouring uses the server's eye ray. A rim can hide the center of the face
// while its far edge is still visible.
function pourPoint(bot: Bot, p: Vec3, face: Vec3) {
  const eye = bot.entity.position.offset(0, (bot.entity as any).eyeHeight ?? 1.62, 0);
  const center = p.offset(0.5, 0.5, 0.5).plus(face.scaled(0.5));
  for (const a of [0, 0.3, -0.3, 0.48, -0.48]) for (const b of [0, 0.3, -0.3, 0.48, -0.48]) {
    const point = face.y ? center.offset(a, 0, b) : face.x ? center.offset(0, a, b) : center.offset(a, b, 0);
    const ray = point.minus(eye);
    const length = ray.norm();
    if (length > 4.5 || ray.dot(face) >= 0) continue;
    const hit = bot.world.raycast(eye, ray.normalize(), length + 0.01) as unknown as { position: Vec3; intersect: Vec3 } | null;
    if (hit?.position.equals(p) && hit.intersect.distanceTo(point) < 0.01) return point;
  }
  throw new ActionError(`cannot see that face at ${fmtPos(p)}`, 'move closer or use an exposed face next to the intended destination');
}

// Right-click a block, optionally holding an item: levers, buttons, doors, trapdoors, gates; hoe on dirt,
// seeds on farmland, bone meal on crops, buckets on a block face, flint_and_steel...
export async function use(ctx: ActionContext, args: { x: number; y: number; z: number; item?: string; face?: string }): Promise<string> {
  const { bot } = ctx;
  const p = new Vec3(Math.floor(args.x), Math.floor(args.y), Math.floor(args.z));
  const b = bot.blockAt(p);
  if (!b) throw new ActionError(`${fmtPos(p)} is not loaded`);
  if ((args.item === 'water_bucket' || args.item === 'lava_bucket') && (b.name === 'lava' || b.name === 'water'))
    throw new ActionError(`${b.name} at ${fmtPos(p)} has no solid face for pouring`,
      'target a visible solid bank with an empty space above it, or a wall facing the intended space. Keep blocks containing lava intact.');
  const before = stateText(b), beforeAbove = stateText(bot.blockAt(p.offset(0, 1, 0)));
  await reach(ctx, p);
  const faces: Record<string, Vec3> = { up: new Vec3(0, 1, 0), down: new Vec3(0, -1, 0), north: new Vec3(0, 0, -1), south: new Vec3(0, 0, 1), east: new Vec3(1, 0, 0), west: new Vec3(-1, 0, 0) };
  const face = faces[args.face ?? 'up'] ?? faces.up;
  // what the game itself answers a click with ("Respawn point set", "You may not rest now")
  let source = p;
  const says: string[] = [], hear = (m: any, kind: string) => { if (kind !== 'chat' && says.length < 2) says.push(String(m)); };
  bot.on('message', hear as any);
  try {
  if (args.item) {
    const item = resolveItemName(bot, args.item);
    if (!item) throw new ActionError(`unknown item "${args.item}"`);
    await hold(bot, item);
    if (item.endsWith('bucket')) {
      const filling = item === 'bucket';
      const liquid = item === 'water_bucket' ? 'water' : item === 'lava_bucket' ? 'lava' : undefined;
      const initial = countItem(bot, item), full = () => bot.inventory.items().filter(i => /^(water|lava|powder_snow|milk)_bucket$/.test(i.name)).length, had = full();
      // filled from a source in plain view: when something stands before the one named, from another of the same water,
      // and when none is seen from here, from where one is
      // (with room to spare round the line of sight: one along the edge of a block is stopped by it)
      const seen = (q: Vec3, eye = bot.entity.position.offset(0, 1.62, 0)) => [[0, 0], [0.2, 0.2], [0.2, -0.2], [-0.2, 0.2], [-0.2, -0.2]].every(([x, z]) => {
        const d = q.offset(0.5 + x, 0.85, 0.5 + z).minus(eye), len = d.norm(), hit: any = len <= 4.5 ? bot.world.raycast(eye, d.scaled(1 / len), len) : { position: eye };
        return !hit || hit.position.equals(q);
      });
      if (filling && /^(water|lava)$/.test(b.name)) {
        const sources = () => bot.findBlocks({ matching: b.type, maxDistance: 6, count: 400 }).filter(q => bot.blockAt(q)?.metadata === 0).sort((x, y) => x.distanceTo(p) - y.distanceTo(p));
        const inView = () => sources().find(q => seen(q));
        if (!inView()) {
          const all = sources().slice(0, 40), goal = new goals.GoalNear(p.x, p.y, p.z, 4);
          goal.isEnd = (n: any) => all.some(q => seen(q, new Vec3(n.x + 0.5, n.y + 1.62, n.z + 0.5)));
          if (all.length) await gotoGoal(ctx, goal, { label: `to where the ${b.name} is in view`, stuckMs: 4000, thinkMs: 1500 }).catch(e => { ctx.check(); if (!(e instanceof ActionError)) throw e; });
        }
        source = inView() ?? p;
        await hold(bot, item);   // (the walk may have dug or placed something)
      }
      const aim = liquid ? pourPoint(bot, p, face) : filling ? source.offset(0.5, 0.85, 0.5)   // (its surface: the rim of a pool hides the middle)
        : p.offset(0.5, 0.5, 0.5).plus(face.scaled(0.5));
      ctx.check();
      await bot.lookAt(aim, true);
      ctx.check();
      bot.activateItem();
      try { await waitFor(() => countItem(bot, item) < initial || ctx.signal.aborted, 1400); }
      finally { bot.deactivateItem(); }
      ctx.check();
      if (countItem(bot, item) >= initial) {
        // say what is in the way: the server fills a bucket only from a source the player looks straight at
        const eye = bot.entity.position.offset(0, 1.62, 0), d = aim.minus(eye);
        const hit: any = filling ? bot.world.raycast(eye, d.scaled(1 / d.norm()), d.norm()) : null;
        const t = bot.blockAt(p);
        const why = hit && !hit.position.equals(p) ? `the view is blocked by ${hit.name} at ${fmtPos(hit.position)}: dig it, or stand where the source is in plain view`
          : filling && t && (t.name === 'water' || t.name === 'lava') && t.metadata !== 0 ? `that ${t.name} is flowing, not a source (find ${t.name} lists sources)`
          : 'check reach, line of sight and fluid source level';
        throw new ActionError(`${item} unchanged at ${fmtPos(p)}`, why);
      }
      if (filling && !(await waitFor(() => full() > had, 1000)))
        throw new ActionError('the bucket was filled, but there was no free slot for it: it dropped at your feet', 'make room (drop something), then pickup');
      if (filling) return `filled the bucket with ${b.name} at ${fmtPos(source)}`;
      if (liquid) {
        const dest = p.plus(face);
        const verified = await waitFor(() => {
          const at = bot.blockAt(dest);
          return (at?.name === liquid && at.metadata === 0) ||
            (liquid === 'water' && !!bot.blockAt(p)?.getProperties().waterlogged);
        }, 700);
        const became = bot.blockAt(dest)?.name ?? '';
        if (!verified && /^(obsidian|cobblestone|stone|basalt)$/.test(became)) return `poured the ${liquid} at ${fmtPos(dest)}: it met ${liquid === 'lava' ? 'water' : 'lava'} there and became ${became}`;
        if (!verified) throw new ActionError(`bucket emptied but no ${liquid} source confirmed at ${fmtPos(dest)}`, 'inspect nearby blocks for fluid reactions before retrying');
      }
    } else await bot.activateBlock(b, face, new Vec3(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5));
  } else await bot.activateBlock(b, face, new Vec3(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5));
  await sleep(300);
  // (a server that lags takes longer to tell of it)
  const same = () => stateText(bot.blockAt(p)) === before && stateText(bot.blockAt(p.offset(0, 1, 0))) === beforeAbove && !says.length;
  if (same()) await waitFor(() => !same() || ctx.signal.aborted, 900);
  } finally { bot.off('message', hear as any); }
  const after = stateText(bot.blockAt(p)), afterAbove = stateText(bot.blockAt(p.offset(0, 1, 0)));
  const target = p.plus(face);
  const afterTarget = stateText(bot.blockAt(target));
  const changes: string[] = [];
  if (after !== before) changes.push(`${fmtPos(p)}: ${before} → ${after}`);
  if (afterAbove !== beforeAbove) changes.push(`${fmtPos(p.offset(0, 1, 0))}: ${beforeAbove} → ${afterAbove}`);
  if (!face.equals(faces.up) && changes.length === 0) changes.push(`${fmtPos(target)} is now ${afterTarget}`);
  // a gate just closed: say whether the pen is shut and which animals are in it
  const g = bot.blockAt(p);
  const pen = g && /_fence_gate$/.test(g.name) && (g.getProperties() as any).open === false ? penCheck(bot, p) : '';
  return (changes.length ? `used ${args.item ?? 'hand'} on ${b.name}: ${changes.join('; ')}` : `used ${args.item ?? 'hand'} on ${b.name}: nothing changed (${after})`) + (says.length ? `; the game says: ${says.join(' / ')}` : '') + (pen ? `; ${pen}` : '');
}

// Top solid block of a column near height y (ignores plants and air).
function surfaceAt(bot: Bot, x: number, z: number, y0: number): Vec3 | null {
  // the level asked for, when it is ground with room above it (under a roof the highest block is the roof)
  const solid = (y: number) => { const b = bot.blockAt(new Vec3(x, y, z)); return !!b && (b.boundingBox === 'block' || b.name === 'farmland'); };
  if (solid(y0) && !solid(y0 + 1)) return new Vec3(x, y0, z);
  for (let y = y0 + 3; y >= y0 - 5; y--) {
    const b = bot.blockAt(new Vec3(x, y, z));
    if (b && b.boundingBox === 'block' || b?.name === 'farmland') return new Vec3(x, y, z);
  }
  return null;
}

function waterNear(bot: Bot, p: Vec3): boolean {
  for (let dx = -4; dx <= 4; dx++) for (let dz = -4; dz <= 4; dz++) for (const dy of [0, 1]) {
    const b = bot.blockAt(p.offset(dx, dy, dz));
    if (b && (b.name === 'water' || (b.getProperties() as any).waterlogged === true)) return true;
  }
  return false;
}

// Till and plant a rectangle of ground (x,z from..to, max 128 cells): hoe on dirt/grass, then the seed on each farmland.
export async function plant(ctx: ActionContext, args: { from: { x: number; z: number }; to: { x: number; z: number }; seed?: string; y?: number; dry_ok?: boolean; bone_meal?: boolean }): Promise<string> {
  const { bot } = ctx;
  const seed = resolveItemName(bot, args.seed ?? 'wheat_seeds') ?? '';
  const crop = CROP_FOR_SEED[seed];
  if (!crop) throw new ActionError(`"${args.seed}" is not a plantable seed`, `use one of: ${Object.keys(CROP_FOR_SEED).join(', ')}`);
  const x0 = Math.min(args.from.x, args.to.x), x1 = Math.max(args.from.x, args.to.x);
  const z0 = Math.min(args.from.z, args.to.z), z1 = Math.max(args.from.z, args.to.z);
  const cells = (x1 - x0 + 1) * (z1 - z0 + 1);
  if (cells > 128) throw new ActionError(`area too large (${cells} cells, max 128)`, 'split it into parts');
  const y0 = Math.floor(args.y ?? bot.entity.position.y - 1);
  const hoe = bot.inventory.items().find(i => i.name.endsWith('_hoe'))?.name;
  let tilled = 0, planted = 0, skipped = 0, noWater = 0, dry = 0;
  const problems = new Set<string>();
  const order: Vec3[] = [];
  for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) { const s = surfaceAt(bot, x, z, y0); if (s) order.push(s); else skipped++; }
  // snake order keeps walking short
  order.sort((a, b) => a.x - b.x || ((a.x - x0) % 2 ? b.z - a.z : a.z - b.z));
  for (const s of order) {
    ctx.check();
    ctx.progress(`farming: ${tilled} tilled, ${planted} planted of ${order.length}`);
    let ground = bot.blockAt(s)!;
    const above = bot.blockAt(s.offset(0, 1, 0));
    // (grass and flowers make room; tilling needs the cell above the ground empty)
    const plant = !!above && above.boundingBox === 'empty' && above.name !== crop && isReplaceable(above.name) && !/water|lava|fire|air$/.test(above.name);
    if (above && above.name !== 'air' && !plant) {
      if (above.name === crop) { skipped++; continue; }
      problems.add(`${above.name} on top`); skipped++; continue;
    }
    // farmland away from water dries back to dirt and crops barely grow: leave those cells unless asked
    if (crop !== 'nether_wart' && !args.dry_ok && !waterNear(bot, s)) { dry++; continue; }
    try {
      if (['grass_block', 'dirt', 'dirt_path', 'coarse_dirt', 'rooted_dirt'].includes(ground.name) && crop !== 'nether_wart') {
        if (!hoe) throw new ActionError('need a hoe to till the ground', 'craft a wooden_hoe (2 planks + 2 sticks)');
        await reach(ctx, s);
        if (above && above.name !== 'air') { await bot.dig(above, true); await sleep(100); }
        await hold(bot, hoe);
        await bot.activateBlock(ground, new Vec3(0, 1, 0), new Vec3(0.5, 1, 0.5));
        await waitFor(() => bot.blockAt(s)?.name === 'farmland', 1000);
        if (bot.blockAt(s)?.name === 'farmland') tilled++;
        ground = bot.blockAt(s)!;
      }
      const soil = crop === 'nether_wart' ? 'soul_sand' : 'farmland';
      if (ground.name !== soil) { problems.add(`${ground.name} cannot be farmed`); skipped++; continue; }
      if (!countItem(bot, seed)) { problems.add(`ran out of ${seed}`); break; }
      await reach(ctx, s);
      await hold(bot, seed);
      await bot.activateBlock(ground, new Vec3(0, 1, 0), new Vec3(0.5, 1, 0.5));
      if (await waitFor(() => bot.blockAt(s.offset(0, 1, 0))?.name === crop, 1000)) planted++;
      if (crop !== 'nether_wart' && !waterNear(bot, s)) noWater++;
    } catch (err: any) {
      if (ctx.signal.aborted || /need a hoe/.test(err.message)) throw err;
      problems.add(err.message); skipped++;
    }
  }
  // bone meal on every crop of the area until it is ripe: a harvest at once, with no wait for growth
  let fed = 0, ripe = 0;
  if (args.bone_meal) {
    for (const s of order) {
      ctx.check();
      const at = s.offset(0, 1, 0);
      if (bot.blockAt(at)?.name !== crop) continue;
      for (let i = 0; i < 12 && !isMatureCrop(bot.blockAt(at)); i++) {
        if (!countItem(bot, 'bone_meal')) { problems.add('ran out of bone_meal (craft it from bones)'); break; }
        ctx.progress(`bone meal: ${ripe} ripe, ${fed} used`);
        await reach(ctx, s);
        await hold(bot, 'bone_meal');
        const before = bot.blockAt(at)!.stateId;
        await bot.activateBlock(bot.blockAt(at)!);
        await waitFor(() => bot.blockAt(at)?.stateId !== before, 600);
        fed++;
      }
      if (isMatureCrop(bot.blockAt(at))) ripe++;
      else if (!countItem(bot, 'bone_meal')) break;
    }
  }
  const parts = [`area (${x0},${z0})..(${x1},${z1}): tilled ${tilled}, planted ${planted} ${crop}`];
  if (args.bone_meal) parts.push(`bone meal: ${fed} used, ${ripe} crops ripe (harvest with collect)`);
  if (skipped) parts.push(`${skipped} cells skipped`);
  if (problems.size) parts.push(`problems: ${[...problems].slice(0, 4).join('; ')}`);
  if (dry) parts.push(`${dry} cells left untouched: no water within 4 blocks on their level (dry_ok=true plants them anyway)`);
  if (noWater || dry) {
    // farmland is hydrated by water on its own level or one above, within 4 blocks
    const ws = bot.findBlocks({ matching: bot.registry.blocksByName.water.id, maxDistance: 64, count: 400 });
    const level = ws.filter(w => w.y === y0 || w.y === y0 + 1).sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position))[0];
    const lower = ws.filter(w => w.y < y0).sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position))[0];
    let hint = noWater ? `${noWater} planted cells have NO water within 4 blocks on their level: they grow very slowly and the farmland dries out` : 'farmland must be within 4 blocks of water on its own level or one below the water';
    if (level) hint += `; nearest usable water (same level y=${level.y}) is at ${fmtPos(level)}: farm x ${level.x - 4}..${level.x + 4}, z ${level.z - 4}..${level.z + 4}`;
    if (lower && (!level || lower.distanceTo(bot.entity.position) < level.distanceTo(bot.entity.position))) hint += `; the water at ${fmtPos(lower)} is LOWER than the farmland (y=${y0}) and does not hydrate it`;
    if (!level) hint += '; no water on this level nearby: dig a hole in the field and pour a water_bucket into it, or farm next to water on its own level';
    parts.push(hint);
  }
  if (planted === 0 && !ripe) throw new ActionError(parts.join('; '));
  return parts.join('; ');
}
