import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { markBuilt, isBuilt, everBuilt, isNaturalBlock, FLOWER, worldChanges } from '../body/body.ts';
import { enclosureHint, roomCheck, penCheck } from '../perception/room.ts';
import { ActionError, type ActionContext } from './runtime.ts';
import { goals, gotoGoal } from './movement.ts';
import { digBlockAt, digCells, mayDig } from './gather.ts';
import { countItem, fmtPos, inventoryCounts, resolveItemName, FACES, visibleFace, isHostile, SPARE, standsAt, standingCell } from '../perception/world.ts';
import { bestWeapon, steer } from './life.ts';
import { sleep, waitFor } from '../util/log.ts';

const REPLACEABLE = new Set(['air', 'cave_air', 'void_air', 'water', 'lava', 'short_grass', 'tall_grass', 'grass', 'fern', 'large_fern',
  'snow', 'dead_bush', 'vine', 'seagrass', 'tall_seagrass', 'fire', 'soul_fire', 'bush', 'short_dry_grass', 'tall_dry_grass', 'leaf_litter',
  'hanging_roots', 'glow_lichen', 'warped_roots', 'crimson_roots', 'nether_sprouts', 'bubble_column']);

// right-clicking these opens/toggles them instead of placing against them
export const INTERACTABLE = /_door$|_trapdoor$|_fence_gate$|chest$|barrel|furnace|smoker|crafting_table|lever|_button$|_bed$|repeater|comparator|note_block|anvil|hopper|dispenser|dropper|enchanting_table|brewing_stand|_shulker_box$|shulker_box|loom|stonecutter|grindstone|cartography_table|smithing_table|lectern|beacon|bell|daylight_detector|jukebox|cake|_sign$|cauldron|composter|respawn_anchor/;

// place against `ref`, sneaking if it is an interactable block
export async function placeAgainst(ctx: ActionContext, ref: any, face: Vec3, opts: any = { swingArm: 'right' }) {
  const { bot } = ctx;
  ctx.check();
  const sneak = INTERACTABLE.test(ref.name);
  try {
    if (sneak) { bot.setControlState('sneak', true); await bot.waitForTicks(2); }
    ctx.check();
    await (bot as any)._placeBlockWithOptions(ref, face, opts);
    markBuilt(bot, ref.position.plus(face));
  } catch (err: any) {
    ctx.check();
    // the server refuses blocks that would overlap an entity: say who is in the way
    if (/Server refused/.test(err?.message ?? '')) {
      const dest = ref.position.plus(face);
      const who = entitiesIn(bot, dest);
      if (who.length) throw new Error(`${who.join(', ')} is standing in ${dest} (blocks cannot be placed inside a player, mob or item frame)`);
    }
    throw err;
  }
  finally { if (sneak && !ctx.signal.aborted) bot.setControlState('sneak', false); }
}

// Entities (other than item drops) whose collision box overlaps block cell p.
export function entitiesIn(bot: Bot, p: Vec3): string[] {
  const out: string[] = [];
  for (const e of Object.values(bot.entities)) {
    if (e === bot.entity || e.name === 'item' || e.name === 'experience_orb') continue;
    const w = (e.width ?? 0.6) / 2, h = e.height ?? 1.8;
    if (e.position.x + w > p.x && e.position.x - w < p.x + 1 && e.position.z + w > p.z && e.position.z - w < p.z + 1 && e.position.y + h > p.y && e.position.y < p.y + 1)
      out.push(e.type === 'player' ? `player ${e.username}` : (e.name ?? 'an entity'));
  }
  return out;
}

export function isReplaceable(name: string | undefined): boolean {
  return !name || REPLACEABLE.has(name) || FLOWER.test(name);   // (a flower is picked first)
}

function occupiedByBot(bot: Bot, p: Vec3): boolean {
  const f = standsAt(bot);
  return p.x === f.x && p.z === f.z && (p.y === f.y || p.y === f.y + 1);
}

// Place one block of `item` at p. Moves within reach if needed. Returns false if no reference face exists yet.
const FALLING = /^(sand|red_sand|gravel|.*_concrete_powder)$/;

// Suggestions only. Keep the requested material unless the caller chooses another.
export function materialOptions(bot: Bot, needed: number, item: string) {
  return [...inventoryCounts(bot)].filter(([name, count]) => {
    if (name === item || count < needed || FALLING.test(name) || INTERACTABLE.test(name)) return false;
    const block = bot.registry.blocksByName[name];
    return block?.boundingBox === 'block' && !block.transparent &&
      !/anvil|magma|tnt|cactus|ice|scaffolding|suspicious_|dragon_egg/.test(name);
  }).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name, count]) => `${name} ×${count}`).join(', ');
}

function checkSupport(bot: Bot, item: string, p: Vec3) {
  const support = bot.blockAt(p.offset(0, -1, 0));
  if (support && isReplaceable(support.name))
    throw new ActionError(`${item} would fall at ${fmtPos(p)}`,
      item === 'sand' || item === 'red_sand'
        ? `craft 1 ${item}stone from 4 ${item} without a table for each unsupported cell. Keep supported walls and add the roof separately.`
        : 'use a stable material for unsupported spans or build supported walls and add a separate roof');
}

// stay: place only from where the player stands; a cell out of reach is refused instead of walked to
export async function placeAt(ctx: ActionContext, item: string, p: Vec3, stay = false): Promise<'placed' | 'present' | 'no_support'> {
  const { bot } = ctx;
  ctx.check();
  const cur = bot.blockAt(p);
  if (cur?.name.replace('wall_torch', 'torch') === item) return 'present';
  if (cur && !isReplaceable(cur.name)) throw new ActionError(`${fmtPos(p)} is occupied by ${cur.name}`);
  if (FALLING.test(item)) checkSupport(bot, item, p);
  if (cur && FLOWER.test(cur.name) && !await digBlockAt(ctx, p, { inPlace: stay })) throw new ActionError(`${fmtPos(p)} is occupied by ${cur.name}`);
  let ref: any = null, face: Vec3 | null = null;
  // prefer plain blocks as reference; interactables only as a last resort (placed while sneaking)
  for (const pass of [0, 1]) for (const f of FACES) {
    if (ref) break;
    const nb = bot.blockAt(p.plus(f));
    if (nb && !isReplaceable(nb.name) && nb.boundingBox === 'block' && (pass === 1 || !INTERACTABLE.test(nb.name))) { ref = nb; face = f.scaled(-1); }
  }
  if (!ref || !face) return 'no_support';
  // never seal the water column over the bot's own head (any column its hitbox overlaps)
  const me = bot.entity.position;
  if (bot.blockAt(me.offset(0, 1.62, 0))?.name === 'water' && p.y > me.y &&
      Math.abs(p.x + 0.5 - me.x) < 0.8 && Math.abs(p.z + 0.5 - me.z) < 0.8)
    throw new ActionError(`placing at ${fmtPos(p)} would cover the water above you`, 'get onto dry ground or the surface first, then place it from the side');
  if (stay && (occupiedByBot(bot, p) || bot.entity.position.offset(0, 1.62, 0).distanceTo(p.offset(0.5, 0.5, 0.5)) > 4.5))
    throw new ActionError(`${fmtPos(p)} is out of reach from where you stand`);
  if (occupiedByBot(bot, p)) {
    await gotoGoal(ctx, new goals.GoalInvert(new goals.GoalNear(p.x, p.y, p.z, 1.5)), { label: 'out of the way', stuckMs: 4000 });
  }
  const eye = bot.entity.position.offset(0, 1.62, 0);
  if (eye.distanceTo(p.offset(0.5, 0.5, 0.5)) > 4.5) {
    // GoalNear measures from the feet: a block overhead can be in reach of the eyes although the goal is not met
    await gotoGoal(ctx, new goals.GoalNear(p.x, p.y, p.z, 3), { label: `near ${fmtPos(p)}`, stuckMs: 8000 }).catch(err => {
      ctx.check();
      if (!(err instanceof ActionError) || bot.entity.position.offset(0, 1.62, 0).distanceTo(p.offset(0.5, 0.5, 0.5)) > 4.5) throw err;
    });
    if (occupiedByBot(bot, p)) await gotoGoal(ctx, new goals.GoalInvert(new goals.GoalNear(p.x, p.y, p.z, 1.5)), { label: 'out of the way', stuckMs: 4000 });
  }
  const it = bot.inventory.items().find(i => i.name === item);
  if (!it) throw new ActionError(`no ${item} left in inventory`);
  if (bot.heldItem?.type !== it.type) {
    await bot.equip(it, 'hand');
    // mineflayer updates heldItem locally at once; give the server a few ticks to switch the held item
    // before we click, or it places the previously held block
    await bot.waitForTicks(3);
  }
  ctx.check();
  try {
    await placeAgainst(ctx, ref, face);
  } catch (err: any) {
    ctx.check();
    // placeBlock sometimes times out waiting for the update although the block was placed
    if (bot.blockAt(p)?.name !== item && isReplaceable(bot.blockAt(p)?.name)) throw new ActionError(`could not place ${item} at ${fmtPos(p)}: ${err.message}`);
  }
  await waitFor(() => !isReplaceable(bot.blockAt(p)?.name), 600);
  const now = bot.blockAt(p)?.name.replace(/(^|_)wall_(?=torch|sign|banner|hanging_sign)/, '$1');   // (stuck on a wall it has another name)
  // (redstone, seeds, string: the block has another name than the item)
  if (now !== item && !isReplaceable(now) && (await import('./orient.ts')).itemForBlock(bot, now!) === item) return 'placed';
  if (now !== item && !isReplaceable(now)) throw new ActionError(`placed ${now} instead of ${item} at ${fmtPos(p)}`);
  return now === item ? 'placed' : 'no_support';
}

// A door set into a wall whose opening is taller than the door leaves a hole above it: say so (the wall is not closed).
export function doorGap(bot: Bot, p: Vec3): string {
  let lower = p;
  const b = bot.blockAt(p);
  if (b && /_fence_gate$/.test(b.name)) { const t = penCheck(bot, p); return t ? `; ${t}` : ''; }
  if (!b || !/_door$/.test(b.name)) return '';
  if ((b.getProperties() as any).half === 'upper') lower = p.offset(0, -1, 0);
  const facing = (bot.blockAt(lower)?.getProperties() as any)?.facing;
  const side = facing === 'north' || facing === 'south' ? [new Vec3(1, 0, 0), new Vec3(-1, 0, 0)] : [new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
  const solid = (q: Vec3) => bot.blockAt(q)?.boundingBox === 'block';
  const top = lower.offset(0, 2, 0);
  const inWall = side.every(d => solid(lower.offset(0, 1, 0).plus(d)) && solid(top.plus(d)));
  if (inWall && isReplaceable(bot.blockAt(top)?.name)) return `; the wall has a hole above the door at ${fmtPos(top)} (the doorway is taller than the 2-block door): fill it to close the wall`;
  const room = roomCheck(bot, lower);
  return room ? `; ${room}` : '';
}

export async function place(ctx: ActionContext, args: { item: string; x?: number; y?: number; z?: number }): Promise<string> {
  const { x, z } = args;
  let y = args.y;
  if (x === undefined && y === undefined && z === undefined) {
    if (args.item.includes('[')) throw new ActionError('a block with a state needs x, y and z');
    if (!countItem(ctx.bot, args.item)) throw new ActionError(`no ${args.item} in inventory`);
    const spot = await placeNearby(ctx, args.item);
    return `placed ${args.item} at ${fmtPos(spot)}`;
  }
  // (no height given: on the ground there, the level nearest to the player's)
  if (y === undefined && [x, z].every(Number.isInteger)) {
    const f = Math.floor(ctx.bot.entity.position.y + 0.01), at = (h: number) => ctx.bot.blockAt(new Vec3(x!, h, z!));
    y = Array.from({ length: 33 }, (_, i) => f + (i % 2 ? -(i + 1) / 2 : i / 2)).find(h => isReplaceable(at(h)?.name) && at(h)?.name !== 'lava' && at(h - 1)?.boundingBox === 'block');
    if (y === undefined) throw new ActionError(`no ground found at x=${x}, z=${z} within 16 blocks of your height`);
  }
  if (![x, y, z].every(Number.isInteger)) throw new ActionError('give x and z (with y, or without it for the ground there), or no coordinates at all for a free place near you');
  // the item may be a block with state ("repeater[facing=west]") or an item that places a block ("redstone", "wheat_seeds")
  const { normalize } = await import('./blueprint.ts');
  const { parseSpec, placeSpec, itemForBlock, specText } = await import('./orient.ts');
  const spec = normalize(ctx.bot, parseSpec(args.item));
  const item = itemForBlock(ctx.bot, spec.name);
  if (!item) throw new ActionError(`"${args.item}" cannot be placed`);
  if (!countItem(ctx.bot, item)) throw new ActionError(`no ${item} in inventory`);
  const p = new Vec3(x!, y!, z!);
  if (/_bed$/.test(spec.name) && !spec.props.facing) {
    const room = (c: Vec3) => isReplaceable(ctx.bot.blockAt(c)?.name) && isReplaceable(ctx.bot.blockAt(c.offset(0, 1, 0))?.name) && ctx.bot.blockAt(c.offset(0, -1, 0))?.boundingBox === 'block';
    const me = ctx.bot.entity.position, way = ([['north', 0, -1], ['south', 0, 1], ['west', -1, 0], ['east', 1, 0]] as [string, number, number][]).filter(([, dx, dz]) => room(p.offset(dx, 0, dz)))
      .sort((a, b) => p.offset(b[1] + 0.5, 0, b[2] + 0.5).distanceTo(me) - p.offset(a[1] + 0.5, 0, a[2] + 0.5).distanceTo(me))[0];
    if (!room(p) || !way) throw new ActionError(`no room for a bed at ${fmtPos(p)}: it takes two cells side by side on solid ground, with air over both`, `${room(p) ? 'the cells beside it are taken or have no floor' : 'that cell itself is taken, has no floor or no air over it'}; give no coordinates and a place is chosen`);
    spec.props = { facing: way[0], part: 'foot' };
  }
  if (Object.keys(spec.props).length || item !== spec.name) {
    const r = await placeSpec(ctx, spec, p);
    if (r === 'no_support') throw new ActionError(`nothing to attach ${specText(spec)} to at ${fmtPos(p)}`, 'it needs a solid block below (or behind, for wall-mounted things)');
    return (r === 'present' ? `${specText(spec)} already at ${fmtPos(p)}` : `placed ${specText(spec)} at ${fmtPos(p)}`) + doorGap(ctx.bot, p);
  }
  // (into the cell the player itself stands in: with a jump, and it stands on top of it then)
  const { bot } = ctx;
  if (p.equals(standsAt(bot)) && bot.entity.onGround && bot.blockAt(p.offset(0, 2, 0))?.boundingBox === 'empty' && bot.registry.blocksByName[item]?.boundingBox === 'block') {
    const { getUp } = await import('./life.ts');
    if (await getUp(ctx, 1, [item], `putting ${item} under your feet`) && bot.blockAt(p)?.name === item) { markBuilt(bot, p); return `placed ${item} at ${fmtPos(p)}, under your feet: you stand on it now`; }
  }
  const r = await placeAt(ctx, item, p);
  if (r === 'no_support') throw new ActionError(`nothing solid next to ${fmtPos(p)} to place against`, 'place a supporting block below or beside it first');
  return (r === 'present' ? `${item} already at ${fmtPos(p)}` : `placed ${item} at ${fmtPos(p)}`) + doorGap(ctx.bot, p);
}

// Place an item from the inventory on free ground next to the bot (crafting tables, furnaces, chests).
export async function placeNearby(ctx: ActionContext, item: string): Promise<Vec3> {
  const { bot } = ctx;
  const me = bot.entity.position.floored();
  const spots: Vec3[] = [];
  for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) for (const dy of [0, 1, -1, 2, -2]) {
    if (Math.abs(dx) + Math.abs(dz) < 1) continue;
    const p = me.offset(dx, dy, dz);
    const below = bot.blockAt(p.offset(0, -1, 0)), at = bot.blockAt(p), above = bot.blockAt(p.offset(0, 1, 0));
    if (!at || !above || !below || !isReplaceable(at.name)) continue;
    // Tables, furnaces and barrels work inside one-block recesses. Leave
    // clearance over a chest so its lid can still open.
    if (item === 'chest' && !isReplaceable(above.name)) continue;
    if (below.boundingBox !== 'block' && !FACES.some(f => bot.blockAt(p.plus(f))?.boundingBox === 'block')) continue;
    if ([at, above].some(b => /^(water|lava|fire)$/.test(b.name)) || entitiesIn(bot, p).length) continue;
    if (/_bed$/.test(item)) {
      const q = p.offset(Math.sign(dx), 0, Math.sign(dz));
      if ((dx && dz) || below.boundingBox !== 'block' || ![q, q.offset(0, 1, 0), p.offset(0, 1, 0)].every(c => isReplaceable(bot.blockAt(c)?.name)) || bot.blockAt(q.offset(0, -1, 0))?.boundingBox !== 'block') continue;
    }
    spots.push(p);
  }
  const cost = (p: Vec3) => p.distanceTo(me) + (bot.blockAt(p.offset(0, -1, 0))?.boundingBox === 'block' ? 0 : 5);
  spots.sort((a, b) => cost(a) - cost(b));
  let attempts = 0;
  for (const p of spots) {
    ctx.check();
    if (!visibleFace(bot, p, true)) continue;
    if (++attempts > 10) break;
    try { if ((await placeAt(ctx, item, p)) === 'placed') return p; }
    catch (err) { if (ctx.signal.aborted) throw err; }
  }
  // walled in by rock on all sides: a niche in it, where nothing but rock lies behind
  for (const p of [1, 0].flatMap(dy => [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([x, z]) => me.offset(x, dy, z)))) {
    const b = bot.blockAt(p);
    const ownCell = !!b && isBuilt(bot, p) && !!enclosureHint(bot);   // (the station closes the cell as well as the block did)
    if (item === 'chest' || !b || b.boundingBox !== 'block' || (!ownCell && (!isNaturalBlock(b.name) || isBuilt(bot, p))) || !mayDig(bot, p) || (b.hardness ?? 99) > 3 || !bot.inventory.items().some(i => i.name.endsWith('_pickaxe')) && (b.hardness ?? 99) >= 1.5) continue;
    if (!ownCell && !FACES.every(f => { const q = p.plus(f); return (q.x === me.x && q.z === me.z) || bot.blockAt(q)?.boundingBox === 'block'; })) continue;
    try { if (await digBlockAt(ctx, p, { inPlace: true }) && (await placeAt(ctx, item, p)) === 'placed') return p; }
    catch (err) { if (ctx.signal.aborted) throw err; }
  }
  const hint = /_bed$/.test(item) ? 'a bed takes 2 cells in line with you on solid ground, with air over both: dig that room first' : item === 'chest' ? 'find an open spot with clearance above the lid'
    : 'look at nearby layers. In tight spaces a single empty cell beside your feet works. Check for liquids, falling blocks and protected builds before digging a side recess.';
  throw new ActionError(`found no free spot to place ${item} nearby`, hint);
}

function shapePositions(shape: string, a: Vec3, b: Vec3): Vec3[] {
  const min = new Vec3(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.min(a.z, b.z));
  const max = new Vec3(Math.max(a.x, b.x), Math.max(a.y, b.y), Math.max(a.z, b.z));
  const out: Vec3[] = [];
  for (let y = min.y; y <= max.y; y++) for (let x = min.x; x <= max.x; x++) for (let z = min.z; z <= max.z; z++) {
    const edgeX = x === min.x || x === max.x, edgeZ = z === min.z || z === max.z, edgeY = y === min.y || y === max.y;
    const keep = shape === 'fill' ? true
      : shape === 'walls' ? (edgeX || edgeZ)
      : shape === 'hollow_box' ? (edgeX || edgeZ || edgeY)
      : shape === 'shelter' ? (edgeX || edgeZ || y === max.y)   // walls + roof, open floor
      : true;
    if (keep) out.push(new Vec3(x, y, z));
  }
  return out;
}

export function interiorReport(shape: 'shelter' | 'hollow_box', a: Vec3, b: Vec3, feet: Vec3): string {
  const min = new Vec3(Math.min(a.x, b.x) + 1, Math.min(a.y, b.y) + Number(shape === 'hollow_box'), Math.min(a.z, b.z) + 1);
  const max = new Vec3(Math.max(a.x, b.x) - 1, Math.max(a.y, b.y) - 1, Math.max(a.z, b.z) - 1);
  const dims = max.minus(min).offset(1, 1, 1);
  const inside = feet.x >= min.x && feet.x <= max.x && feet.z >= min.z && feet.z <= max.z &&
    feet.y >= min.y && feet.y + 1 <= max.y;
  const fit = dims.x < 1 || dims.z < 1 || dims.y < 2 ? 'too small to stand in' : inside ? 'you are inside the bounds' : 'you are outside the interior';
  return `planned interior ${Math.max(0, dims.x)}×${Math.max(0, dims.y)}×${Math.max(0, dims.z)} (x,y,z), ${fit}, feet at ${fmtPos(feet)}`;
}

// Build a whole structure in one call: shapes over a box, or an explicit list of positions.
// What the walks of a build or of planting put down to climb or cross is no part of the work: what stands about of it is
// taken away at the end, as far as the hand reaches, and the rest is named.
const STEPPING = new RegExp(`^(grass_block|${SPARE.join('|')})$`);
export async function tidy(ctx: ActionContext, since: number): Promise<string> {
  const { bot } = ctx, open = (p: Vec3) => bot.blockAt(p)?.boundingBox === 'empty';
  const left = () => [...new Map(worldChanges(bot).filter(c => c.t >= since && c.by === 'me' && c.kind === 'placed').map(c => [`${c.x},${c.y},${c.z}`, new Vec3(c.x, c.y, c.z)])).values()]
    .filter(p => STEPPING.test(bot.blockAt(p)?.name ?? '') && !everBuilt(bot, p) && !open(p.offset(0, -1, 0))
      && /^(cave_)?air$/.test(bot.blockAt(p.offset(0, 1, 0))?.name ?? '') && [[1, 0], [-1, 0], [0, 1], [0, -1]].filter(([x, z]) => open(p.offset(x, 0, z))).length >= 3)
    .sort((a, b) => b.y - a.y);
  const until = Date.now() + 10_000, tried = new Set<string>();
  for (let p: Vec3 | undefined; Date.now() < until; ) {
    p = left().find(q => !tried.has(q.toString()) && bot.entity.position.offset(0, 1.62, 0).distanceTo(q.offset(0.5, 0.5, 0.5)) <= 4.3);
    if (!p) break;
    tried.add(p.toString());
    try { await digBlockAt(ctx, p, { inPlace: true, byHand: { count: 0 } }); } catch { ctx.check(); }
  }
  const rest = left();
  return rest.length ? `; stepping stones left standing: ${rest.slice(0, 6).map(p => `${bot.blockAt(p)!.name} at ${fmtPos(p)}`).join(', ')}${rest.length > 6 ? ` and ${rest.length - 6} more` : ''}` : '';
}

export async function build(ctx: ActionContext, args: {
  item: string; shape?: 'fill' | 'walls' | 'hollow_box' | 'shelter' | 'roof'; from?: { x: number; y: number; z: number }; to?: { x: number; y: number; z: number };
  positions?: { x: number; y: number; z: number }[]; door?: boolean; stay?: boolean;
}): Promise<string> {
  const { bot } = ctx;
  if (!args.item) throw new ActionError('build needs item (with shape+from+to or positions), or a blueprint: origin + palette + layers');
  const item = resolveItemName(bot, args.item);
  if (!item || !bot.registry.blocksByName[item]) throw new ActionError(`"${args.item}" is not a placeable block`);
  let cell: Vec3 | undefined;
  // A shelter with no box is built around where the player stands when the action starts (coordinates typed
  // a moment earlier are stale after a fall or a knock-back).
  if (args.shape === 'shelter' && !args.from && !args.to && !args.positions?.length) {
    // only the cells that touch the player: the corners keep nothing out, and each block is half a second under fire
    const f = standsAt(bot), sides = [[1, 0], [-1, 0], [0, 1], [0, -1]];
    const roof = f.offset(0, 2, 0), near = Object.values(bot.entities).filter(e => e !== bot.entity && isHostile(e) && e.position.distanceTo(f) < 40)
      .sort((a, b) => a.position.distanceTo(f) - b.position.distanceTo(f))[0]?.position;
    if (near) sides.sort((a, b) => f.offset(a[0], 0, a[1]).distanceTo(near) - f.offset(b[0], 0, b[1]).distanceTo(near));
    // (what the roof hangs on goes on the side away from the danger, where nobody stands in the way)
    const top = sides.map(([x, z]) => f.offset(x, 2, z)), held = [...top, f.offset(0, 3, 0)].some(p => !isReplaceable(bot.blockAt(p)?.name));
    // (over a drop the wall has nothing to stand on: first a block beside the ground under the feet)
    const solid = (p: Vec3) => !isReplaceable(bot.blockAt(p)?.name);
    const foot = (c: Vec3) => [c, c.offset(0, 1, 0)].some(p => solid(p) || FACES.some(d => solid(p.plus(d)))) ? [] : [c.offset(0, -1, 0)];
    args = { ...args, positions: [...sides.flatMap(([x, z]) => [...foot(f.offset(x, 0, z)), f.offset(x, 0, z), f.offset(x, 1, z)]), ...(held ? [] : [top[3]]), roof] };
    cell = f;
  }
  if (args.shape === 'roof' && !args.positions?.length) {
    // 3×3 right over the head, on a corner post where there is nothing to hang it on
    const f = standingCell(bot.entity.position), solid = (p: Vec3) => !isReplaceable(bot.blockAt(p)?.name);
    const top = [0, -1, 1].flatMap(x => [0, -1, 1].map(z => f.offset(x, 2, z)));
    const held = top.some(p => FACES.some(d => solid(p.plus(d))));
    const post = held ? [] : [[-1, -1], [1, -1], [-1, 1], [1, 1]].filter(([x, z]) => solid(f.offset(x, -1, z)) && [0, 1, 2].every(y => !entitiesIn(bot, f.offset(x, y, z)).length)).slice(0, 1);
    args = { ...args, stay: true, positions: [...post.flatMap(([x, z]) => [f.offset(x, 0, z), f.offset(x, 1, z)]), ...top] };
  }
  let positions: Vec3[];
  if (args.positions?.length) positions = args.positions.map(p => new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)));
  else if (args.from && args.to) positions = shapePositions(args.shape ?? 'fill', new Vec3(args.from.x, args.from.y, args.from.z), new Vec3(args.to.x, args.to.y, args.to.z));
  else throw new ActionError('build needs from+to (with a shape) or positions');
  if (positions.length > 400) throw new ActionError(`structure too large (${positions.length} blocks, max 400 per call)`, 'split it into parts');
  if (args.door && args.from && args.to) {
    // leave a 1x2 doorway in the middle of the wall at min z, at the lowest level
    const minY = Math.min(args.from.y, args.to.y), minZ = Math.min(args.from.z, args.to.z);
    const midX = Math.floor((args.from.x + args.to.x) / 2);
    positions = positions.filter(p => !(p.x === midX && p.z === minZ && (p.y === minY || p.y === minY + 1)));
  }
  positions = [...new Map(positions.map(p => [p.toString(), p])).values()];
  // Only empty cells and our own replaceable builds consume materials.
  const missing = positions.filter(p => bot.blockAt(p)?.name !== item);
  const own = missing.filter(p => {
    const name = bot.blockAt(p)?.name;
    if (!name || isReplaceable(name) || name.endsWith('_door')) return false;
    if (args.shape === 'shelter' && INTERACTABLE.test(name)) return false;
    return isBuilt(bot, p);
  });
  const replacing = new Set(own);
  const todo = missing.filter(p => replacing.has(p) || isReplaceable(bot.blockAt(p)?.name));
  // Check support before tearing down existing blocks or placing a falling roof.
  if (FALLING.test(item)) {
    const planned = new Set(todo.map(p => p.toString()));
    for (const p of todo) {
      const below = p.offset(0, -1, 0);
      if (planned.has(below.toString()) || bot.blockAt(p)?.name === item) continue;
      checkSupport(bot, item, p);
    }
  }
  const have = countItem(bot, item);
  if (have < todo.length) {
    const alternatives = materialOptions(bot, todo.length, item);
    throw new ActionError(`need ${todo.length} ${item} for this structure but have ${have}`,
      `collect or craft ${todo.length - have} more ${item}` +
      (alternatives ? `; if material is flexible, available alternatives: ${alternatives}` : ''));
  }
  let rebuilt = 0, rebuildErr = '';
  if (own.length) { const d = await digCells(ctx, own); rebuilt = d.dug; rebuildErr = d.failed ? `${d.failed} of your own blocks could not be dug (last: ${d.lastErr.slice(0, 160)})` : ''; }
  // bottom-up, then nearest first
  // (a shelter for one is listed already: side by side in its full height, or what comes climbs on the lower half; the
  // side of the danger first)
  if (!cell) todo.sort((a, b) => a.y - b.y || a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position));
  let placed = 0, occupied = missing.length - todo.length, failed = 0, lastErr = '', unreached = 0;
  let pending = todo;
  // (off the middle of the cell the player's own body stands in the way of the walls)
  if (cell) for (const until = Date.now() + 1200; Date.now() < until; await sleep(50, ctx.signal)) {
    const off = cell.offset(0.5, 0, 0.5).minus(bot.entity.position), l = Math.hypot(off.x, off.z);
    bot.setControlState('sneak', l > 0.18);
    steer(bot, l > 0.18 ? new Vec3(off.x / l, 0, off.z / l) : null);
    if (l <= 0.18) break;
  }
  if (cell) { steer(bot, null); bot.setControlState('sneak', false); }
  // (a roof grows out of its post a block at a time: on as long as something is placed)
  for (let pass = 0, before = 0; pass < 10 && pending.length && (cell || pass < 3 || placed > before); pass++) {
    before = placed;
    const next: Vec3[] = [];
    for (const p of pending) {
      ctx.check();
      ctx.progress(`building: ${placed}/${todo.length} placed`);
      try {
        const r = await placeAt(ctx, item, p, !!args.stay);
        if (r === 'placed') placed++;
        else if (r === 'no_support') next.push(p);
      } catch (err: any) {
        if (ctx.signal.aborted) throw err;
        // (what stands in the cell is struck, and the cell tried again)
        if (cell && /could not place|is standing in/.test(err.message)) { next.push(p); lastErr = err.message; await strikeAt(ctx, p); }
        else if (/out of reach from where you stand/.test(err.message)) unreached++;
        else if (/occupied/.test(err.message)) occupied++;
        // (refused from here and now: tried again from where the others leave the player)
        else if (pass < 2 && /could not place/.test(err.message)) next.push(p);
        else { failed++; lastErr = err.message; }
        if (/no .* left/.test(err.message)) break;
      }
    }
    pending = next;
  }
  const parts = [`placed ${placed}/${todo.length} ${item}`];
  if (cell) {
    const open = [[1, 0], [-1, 0], [0, 1], [0, -1]].flatMap(([x, z]) => [cell!.offset(x, 0, z), cell!.offset(x, 1, z)]).concat(cell.offset(0, 2, 0)).filter(p => bot.blockAt(p)?.boundingBox !== 'block');
    const now = standsAt(bot);
    if (!now.equals(cell)) throw new ActionError(`the shelter is at ${fmtPos(cell)}, but you were pushed out of it: you stand at ${fmtPos(now)}; ${parts[0]}`, 'build it again where you stand, or get away');
    if (open.length) throw new ActionError(`the shelter is not closed: still open ${open.map(fmtPos).join(', ')}; ${parts[0]}${lastErr ? ` (${lastErr})` : ''}`, 'place blocks in these cells, or build the shelter again: what is there stays');
    parts.push(`you stand at ${fmtPos(cell)}, closed in on all sides and above`);
  }
  if (unreached) parts.push(`${unreached} out of reach from where you stand (stay=true: stand nearer and build again)`);
  if ((args.shape === 'shelter' || args.shape === 'hollow_box') && args.from && args.to && !args.positions?.length)
    parts.push(interiorReport(args.shape, new Vec3(args.from.x, args.from.y, args.from.z),
      new Vec3(args.to.x, args.to.y, args.to.z), bot.entity.position.floored()));
  if (positions.length > missing.length) parts.push(`${positions.length - missing.length} already there`);
  if (rebuilt) parts.push(`${rebuilt} of your own blocks dug and replaced`);
  if (rebuildErr) parts.push(rebuildErr);
  if (occupied) parts.push(`${occupied} spots occupied by other blocks (left as is)`);
  if (pending.length) parts.push(`${pending.length} had nothing to attach to`);
  if (failed) parts.push(`${failed} failed (${lastErr})`);
  if (placed === 0 && missing.length) throw new ActionError(parts.join('; '));
  return parts.join('; ');
}

// Walk a straight line inside a closed tube that is built as one goes: the way across open ground, or a drop,
// under fire. The next cell is closed on every side before the plug in front of it is taken out.
async function strikeAt(ctx: ActionContext, cell: Vec3) {
  const { bot } = ctx, eye = bot.entity.position.offset(0, 1.62, 0);
  const mob = Object.values(bot.entities).filter(e => e !== bot.entity && e.isValid !== false && isHostile(e) && e.position.distanceTo(cell.offset(0.5, 0, 0.5)) < 2.5 && e.position.offset(0, 1.2, 0).distanceTo(eye) < 3.2)
    .sort((a, b) => a.position.distanceTo(eye) - b.position.distanceTo(eye))[0];
  const weapon = bestWeapon(bot);
  if (mob && weapon) {
    if (bot.heldItem?.type !== weapon.type) { await bot.equip(weapon, 'hand'); await sleep(650, ctx.signal); }
    await bot.lookAt(mob.position.offset(0, 1.2, 0), true);
    bot.attack(mob);
  }
  await sleep(!mob ? 200 : weapon?.name.endsWith('_axe') ? 1100 : 650, ctx.signal);
}

export async function coverWalk(ctx: ActionContext, args: { x?: number; z?: number }): Promise<string> {
  const { bot } = ctx;
  const start = standsAt(bot);
  const dx = (args.x ?? start.x) - start.x, dz = (args.z ?? start.z) - start.z;
  if ((dx === 0) === (dz === 0)) throw new ActionError('a covered walk goes straight along x or along z', `you stand at ${fmtPos(start)}: give x (other than ${start.x}) or z (other than ${start.z})`);
  const steps = Math.abs(dx || dz), dir = new Vec3(Math.sign(dx), 0, Math.sign(dz)), side = new Vec3(dir.z, 0, dir.x);
  const up = new Vec3(0, 1, 0);
  const solid = (p: Vec3) => { const b = bot.blockAt(p); return !!b && b.boundingBox === 'block' && !/_door$|_fence|_gate$|_slab|_stairs/.test(b.name); };
  // (the plug in front is dug out again at every step: soft stone first, which costs neither time nor pickaxe)
  const material = (soft = false) => {
    const have = inventoryCounts(bot);
    if (soft && (have.get('netherrack') ?? 0) > 0) return 'netherrack';
    return SPARE.find(n => (have.get(n) ?? 0) > 0);
  };
  let placed = 0;
  const close = async (p: Vec3, soft = false) => {
    if (solid(p)) return;
    const until = Date.now() + 25_000;
    for (let go = 0; go < 2; go++) {
      const item = material(soft);
      if (!item) throw new ActionError('no blocks left for the cover', `${placed} placed; you are closed in here: get more blocks from the walls behind you or the ground`);
      try { if (await placeAt(ctx, item, p, true) === 'placed') { placed++; return; } } catch (err: any) {
        ctx.check();
        // a mob stands in the cell: the cell the player is in is still closed, so there is time. A blow needs reach, not sight.
        if (/is standing in/.test(err.message) && Date.now() < until) { await strikeAt(ctx, p); go = -1; continue; }
        if (go) throw err;
      }
      if (solid(p)) return;
      await sleep(150, ctx.signal);
    }
  };
  const around = async (c: Vec3) => {
    await close(c.minus(up));
    for (const s of [side, side.scaled(-1)]) { await close(c.plus(s)); await close(c.plus(s).plus(up)); }
    const roof = c.offset(0, 2, 0);
    if (!solid(roof)) {
      if (!FACES.some(f => solid(roof.plus(f)))) await close(roof.plus(side));   // (a roof block needs a neighbour to hold on to)
      await close(roof);
    }
  };
  const plug = async (c: Vec3) => { await close(c, true); await close(c.plus(up), true); };
  let c = start;
  await plug(c.plus(dir));
  // (behind lies the tube of an earlier walk: it is closed as it is, and a plug would only shut off the way back)
  const tube = (q: Vec3) => !solid(q) && !solid(q.plus(up)) && [q.minus(up), q.offset(0, 2, 0), q.plus(side), q.plus(side).plus(up), q.minus(side), q.minus(side).plus(up)].every(solid);
  // (its far end too, and nothing in it)
  let back = c.minus(dir);
  for (let i = 0; i < 64 && tube(back) && !Object.values(bot.entities).some(e => e !== bot.entity && isHostile(e) && e.position.floored().equals(back)); i++) back = back.minus(dir);
  if (!solid(back) || !solid(back.plus(up))) await plug(c.minus(dir));
  await around(c);
  for (let i = 0; i < steps; i++) {
    ctx.progress(`covered walk: ${i}/${steps} cells`);
    const n = c.plus(dir);
    await around(n);
    // (the next cells are a closed tube already and nothing hostile stands in it: just walk)
    const clear = [0, 1, 2, 3].every(k => tube(n.plus(dir.scaled(k))))
      && !Object.values(bot.entities).some((e: any) => {
        if (!isHostile(e) || !e.position) return false;
        const o = e.position.floored().minus(n), ahead = o.x * dir.x + o.z * dir.z, off = Math.abs(o.x * side.x + o.z * side.z);
        return ahead >= 0 && ahead < 16 && off === 0 && Math.abs(o.y) < 2;
      });
    if (!clear) await plug(n.plus(dir));
    for (const p of [n.plus(up), n]) if (bot.blockAt(p)?.boundingBox === 'block') await digBlockAt(ctx, p, { inPlace: true });
    const until = Date.now() + 8000, to = n.offset(0.5, 0, 0.5);
    try {
      while (Math.hypot(bot.entity.position.x - to.x, bot.entity.position.z - to.z) > 0.25) {
        ctx.check();
        if (Date.now() > until) throw new ActionError(`could not step to ${fmtPos(n)}`, 'something stands in the way: look mode=layers');
        await bot.lookAt(to.offset(0, 1.62, 0), true);
        bot.setControlState('forward', true);
        await sleep(25, ctx.signal);
      }
    } finally { bot.clearControlStates(); }
    c = n;
  }
  return `at ${fmtPos(c)} in a closed tube ${steps} cells long (${placed} blocks placed); ${solid(c.plus(dir)) ? `the cell ahead ${fmtPos(c.plus(dir))} is plugged: dig it to look out` : 'it goes on ahead'}`;
}
