import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { ActionError, type ActionContext } from './runtime.ts';
import { goals, gotoGoal } from './movement.ts';
import { INTERACTABLE, placeAgainst } from './build.ts';
import { fmtPos } from '../perception/world.ts';
import { FLOWER } from '../body/body.ts';
import { waitFor } from '../util/log.ts';

// Placing blocks in a given state (facing, half, axis, face). Rules as measured on 1.21.11:
//  - facing = OPPOSITE of the look direction: furnace, chest, repeater, comparator, piston, dispenser, barrel, pumpkin...
//    (the default for blocks with a facing property)
//  - facing = SAME as the look direction: stairs, doors, fence gates, beds, observer, lever/button on floor/ceiling
//  - facing = normal of the clicked face: wall torches, ladders, wall signs/banners, lever/button on a wall,
//    trapdoors on a wall, end rods; hopper points INTO the clicked block
//  - axis = axis of the clicked face: logs, pillars, chains, hay

export interface BlockSpec { name: string; props: Record<string, string> }

export function parseSpec(s: string): BlockSpec {
  const m = s.trim().toLowerCase().replace(/^minecraft:/, '').match(/^([a-z0-9_]+)\s*(?:\[(.*)\])?$/);
  if (!m) throw new ActionError(`bad block spec "${s}"`, 'use name or name[prop=value,...], e.g. oak_stairs[facing=north,half=top]');
  const props: Record<string, string> = {};
  for (const kv of (m[2] ?? '').split(',').map(x => x.trim()).filter(Boolean)) {
    const [k, v] = kv.split('=').map(x => x.trim());
    if (k && v) props[k] = v;
  }
  return { name: m[1], props };
}

export function specText(s: BlockSpec): string {
  const p = Object.entries(s.props).map(([k, v]) => `${k}=${v}`).join(',');
  return p ? `${s.name}[${p}]` : s.name;
}

const SPECIAL_ITEM: Record<string, string> = {
  redstone_wire: 'redstone', wall_torch: 'torch', redstone_wall_torch: 'redstone_torch', soul_wall_torch: 'soul_torch',
  wheat: 'wheat_seeds', carrots: 'carrot', potatoes: 'potato', beetroots: 'beetroot_seeds', melon_stem: 'melon_seeds',
  pumpkin_stem: 'pumpkin_seeds', tripwire: 'string', cocoa: 'cocoa_beans', sweet_berry_bush: 'sweet_berries',
  water: 'water_bucket', lava: 'lava_bucket', powder_snow: 'powder_snow_bucket', bamboo_sapling: 'bamboo',
};

// item that places this block (null if none)
export function itemForBlock(bot: Bot, block: string): string | null {
  if (SPECIAL_ITEM[block]) return SPECIAL_ITEM[block];
  if (block.endsWith('_wall_sign')) return block.replace('_wall_sign', '_sign');
  if (block.endsWith('_wall_hanging_sign')) return block.replace('_wall_hanging_sign', '_hanging_sign');
  if (block.endsWith('_wall_banner')) return block.replace('_wall_banner', '_banner');
  if (block.endsWith('_wall_head') || block.endsWith('_wall_skull')) return block.replace('_wall_', '_');
  return bot.registry.itemsByName[block] ? block : null;
}

const DIRS: Record<string, Vec3> = {
  north: new Vec3(0, 0, -1), south: new Vec3(0, 0, 1), east: new Vec3(1, 0, 0), west: new Vec3(-1, 0, 0), up: new Vec3(0, 1, 0), down: new Vec3(0, -1, 0),
};
const AXES: Record<string, Vec3[]> = { x: [DIRS.east, DIRS.west], y: [DIRS.down, DIRS.up], z: [DIRS.north, DIRS.south] };

type Rule = 'look_opposite' | 'look_same' | 'face' | 'face_into';
function facingRule(name: string, props: Record<string, string>): Rule {
  if (/_wall_torch$|^wall_torch$|^ladder$|_wall_sign$|_wall_hanging_sign$|_wall_banner$|_wall_head$|_wall_skull$|^end_rod$|^lightning_rod$|^tripwire_hook$|^cocoa$|amethyst_bud$|^amethyst_cluster$/.test(name)) return 'face';
  if (name === 'hopper') return 'face_into';
  if ((name === 'lever' || name.endsWith('_button'))) return props.face === 'wall' ? 'face' : 'look_same';
  if (name.endsWith('_trapdoor')) return 'look_opposite';
  if (/_stairs$|_door$|_fence_gate$|_bed$|^observer$/.test(name)) return 'look_same';
  return 'look_opposite';
}

// things that sit on the block below (or hang from above)
function attachesBelow(name: string): boolean {
  return /^redstone_wire$|^repeater$|^comparator$|_door$|_pressure_plate$|rail$|_carpet$|^torch$|^redstone_torch$|^soul_torch$|_sapling$|^wheat$|^carrots$|^potatoes$|^beetroots$|_bed$|^snow$|^lantern$|_sign$|_banner$|_candle$|^candle$|^flower_pot$|^sugar_cane$|^cactus$/.test(name);
}

interface Placement { ref: Vec3; face: Vec3; look?: Vec3; delta?: Vec3 }

// Ways to place `spec` at p: reference block + clicked face (+ look direction), best first.
function placements(bot: Bot, spec: BlockSpec, p: Vec3): Placement[] {
  const { name, props } = spec;
  const out: Placement[] = [];
  const solid = (v: Vec3) => { const b = bot.blockAt(v); return !!b && b.boundingBox === 'block' && !/water|lava|leaves/.test(b.name); };
  const f = props.facing ? DIRS[props.facing] : undefined;
  const half = props.half ?? (props.type === 'top' || props.type === 'bottom' ? props.type : undefined);
  const rule = facingRule(name, props);

  if (props.axis && AXES[props.axis]) {
    for (const d of AXES[props.axis]) if (solid(p.plus(d))) out.push({ ref: p.plus(d), face: d.scaled(-1) });
    return out;
  }
  if (f && (rule === 'face' || rule === 'face_into')) {
    const behind = rule === 'face' ? p.minus(f) : p.plus(f);
    const n = rule === 'face' ? f : f.scaled(-1);
    if (solid(behind)) out.push({ ref: behind, face: n });
    return out;
  }
  // lever/button on floor or ceiling, everything else that attaches below
  const look = f ? (rule === 'look_same' ? f : f.scaled(-1)) : undefined;
  if (props.face === 'ceiling' || (half === 'top' && !/_door$/.test(name))) {
    if (solid(p.offset(0, 1, 0))) out.push({ ref: p.offset(0, 1, 0), face: DIRS.down, look });
    if (half === 'top') for (const d of [DIRS.north, DIRS.south, DIRS.east, DIRS.west]) if (solid(p.plus(d)))
      out.push({ ref: p.plus(d), face: d.scaled(-1), look, delta: new Vec3(0.5 - d.x * 0.5, 0.8, 0.5 - d.z * 0.5) });
    return out;
  }
  if (solid(p.offset(0, -1, 0))) out.push({ ref: p.offset(0, -1, 0), face: DIRS.up, look });
  if (!attachesBelow(name) && props.face !== 'floor') {
    for (const d of [DIRS.north, DIRS.south, DIRS.east, DIRS.west, DIRS.up]) if (solid(p.plus(d)))
      out.push({ ref: p.plus(d), face: d.scaled(-1), look, delta: half === 'bottom' ? new Vec3(0.5 - d.x * 0.5, 0.2, 0.5 - d.z * 0.5) : undefined });
  }
  return out;
}

// true if the block at p matches the spec (name and every given property; 'half' of doors only checks the lower part)
export function matches(bot: Bot, spec: BlockSpec, p: Vec3): boolean {
  const b = bot.blockAt(p);
  if (!b) return false;
  const want = spec.name === 'torch' && spec.props.facing ? 'wall_torch' : spec.name;
  if (b.name !== want) return false;
  const have = b.getProperties() as Record<string, any>;
  // (a gate is the same gate from both sides, and turns to whoever opens it)
  const side = (v: string) => /_fence_gate$/.test(b.name) ? ({ south: 'north', west: 'east' } as Record<string, string>)[v] ?? v : v;
  return Object.entries(spec.props).every(([k, v]) => have[k] === undefined || side(String(have[k])) === side(v));
}

export function needsOrientation(spec: BlockSpec): boolean {
  return ['facing', 'axis', 'half', 'type', 'face'].some(k => spec.props[k] !== undefined);
}

// Place a block in the given state at p. 'present' if already there, 'no_support' if nothing to attach to yet.
export async function placeSpec(ctx: ActionContext, spec: BlockSpec, p: Vec3): Promise<'placed' | 'present' | 'no_support'> {
  const { bot } = ctx;
  ctx.check();
  if (matches(bot, spec, p)) return 'present';
  const cur = bot.blockAt(p);
  if (cur && FLOWER.test(cur.name)) await bot.dig(cur, true).catch(() => {});
  else if (cur && !['air', 'cave_air', 'water', 'short_grass', 'tall_grass', 'fern', 'snow'].includes(cur.name))
    throw new ActionError(`${fmtPos(p)} is occupied by ${cur.name}`);
  const item = itemForBlock(bot, spec.name);
  if (!item) throw new ActionError(`${spec.name} cannot be placed from an item`);
  if (/_door$/.test(spec.name)) {
    const up = bot.blockAt(p.offset(0, 1, 0));
    if (up && !['air', 'cave_air', 'short_grass', 'tall_grass', 'fern', 'snow'].includes(up.name))
      throw new ActionError(`a door is 2 blocks tall: ${fmtPos(p.offset(0, 1, 0))} above it is ${up.name}`, 'dig that block first');
  }
  // plain reference blocks first; interactables (doors, chests...) only while sneaking, as a last resort
  const opts = placements(bot, spec, p).sort((a, b) => Number(INTERACTABLE.test(bot.blockAt(a.ref)?.name ?? '')) - Number(INTERACTABLE.test(bot.blockAt(b.ref)?.name ?? '')));
  if (!opts.length) return 'no_support';
  const inv = bot.inventory.items().find(i => i.name === item);
  if (!inv) throw new ActionError(`no ${item} left in inventory`);
  // stand within reach but not inside the target (or on top of it)
  const f = bot.entity.position.floored();
  const inside = f.x === p.x && f.z === p.z && f.y >= p.y - 1 && f.y <= p.y + 1;
  if (inside || bot.entity.position.offset(0, 1.62, 0).distanceTo(p.offset(0.5, 0.5, 0.5)) > 4.3) {
    await gotoGoal(ctx, new goals.GoalCompositeAll([new goals.GoalNear(p.x, p.y, p.z, 3), new goals.GoalInvert(new goals.GoalNear(p.x, p.y, p.z, 1.2))]),
      { label: `near ${fmtPos(p)}`, stuckMs: 8000 }).catch(err => { if (ctx.signal.aborted) throw err; });
  }
  ctx.check();
  if (bot.heldItem?.type !== inv.type) { await bot.equip(inv, 'hand'); await bot.waitForTicks(3); }
  let lastErr = '';
  for (const o of opts) {
    ctx.check();
    const ref = bot.blockAt(o.ref)!;
    const eye = bot.entity.position.offset(0, 1.62, 0);
    if (o.look) {
      // face the required direction (slightly downward so 3D blocks do not turn up/down unless asked)
      const pitchDown = spec.props.facing === 'up' || spec.props.facing === 'down' ? 0 : -0.3;
      const target = o.look.y !== 0 ? eye.offset(0.001, o.look.y * 10, 0) : eye.plus(o.look.scaled(10)).offset(0, pitchDown * 10, 0);
      await bot.lookAt(target, true);
    } else {
      await bot.lookAt(o.ref.offset(0.5 + o.face.x * 0.5, 0.5 + o.face.y * 0.5, 0.5 + o.face.z * 0.5), true);
    }
    await bot.waitForTicks(1);
    try {
      await placeAgainst(ctx, ref, o.face, { forceLook: 'ignore', swingArm: 'right', delta: o.delta });
    } catch (err: any) { ctx.check(); lastErr = err.message; }
    await waitFor(() => bot.blockAt(p)?.name !== cur?.name, 600);
    if (matches(bot, spec, p)) return 'placed';
    const now = bot.blockAt(p);
    if (now && now.name !== cur?.name && !['air', 'cave_air', 'water'].includes(now.name)) {
      throw new ActionError(`placed ${now.name}${JSON.stringify(now.getProperties())} at ${fmtPos(p)}, wanted ${specText(spec)}`);
    }
  }
  throw new ActionError(`could not place ${specText(spec)} at ${fmtPos(p)}${lastErr ? `: ${lastErr}` : ''}`);
}
