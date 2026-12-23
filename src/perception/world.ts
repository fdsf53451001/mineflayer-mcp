import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';

const HOSTILE = new Set([
  'zombie', 'husk', 'drowned', 'zombie_villager', 'skeleton', 'stray', 'bogged', 'parched', 'creeper', 'spider', 'cave_spider',
  'witch', 'slime', 'magma_cube', 'phantom', 'enderman', 'blaze', 'ghast', 'wither_skeleton', 'piglin_brute', 'hoglin',
  'zoglin', 'pillager', 'vindicator', 'evoker', 'ravager', 'vex', 'guardian', 'elder_guardian', 'silverfish', 'endermite',
  'shulker', 'warden', 'breeze', 'creaking', 'zombified_piglin',
]);
// neutral mobs only attack when provoked: a threat once they have struck the player (struckMe, set by watchVitals), for a
// while; an enderman also while its mouth is open (17, "creepy"): it is after somebody
const NEUTRAL_UNLESS_ANGRY = new Set(['enderman', 'zombified_piglin', 'spider']);

export function isHostile(e: any): boolean {
  if (!e?.name || e.type === 'player') return false;
  if (!HOSTILE.has(e.name)) return e.type === 'hostile';
  if (NEUTRAL_UNLESS_ANGRY.has(e.name) && e.name !== 'spider') return Date.now() - (e.struckMe ?? 0) < 30_000 || (e.name === 'enderman' && e.metadata?.[17] === true);
  return true;
}

// Cobwebs the body is in (or would be with a jump of `up`): it hangs there, and every step is a crawl.
export function websRound(bot: Bot, up = 0): Vec3[] {
  const p = bot.entity.position, out: Vec3[] = [];
  for (let y = Math.floor(p.y); y <= Math.floor(p.y + 1.8 + up); y++)
    for (const x of new Set([Math.floor(p.x - 0.3), Math.floor(p.x + 0.3)]))
      for (const z of new Set([Math.floor(p.z - 0.3), Math.floor(p.z + 0.3)]))
        if (bot.blockAt(new Vec3(x, y, z))?.name === 'cobweb') out.push(new Vec3(x, y, z));
  return out;
}

// Hostile to this very player: piglins leave whoever wears gold alone, until one of them is wronged.
export function isEnemy(bot: any, e: any): boolean {
  return isHostile(e) && !(e.name === 'piglin' && Date.now() - (e.struckMe ?? 0) > 30_000 && [5, 6, 7, 8].some(i => bot.inventory?.slots?.[i]?.name.startsWith('golden_')));
}

// Blocks worth listing in observations (everything else is "terrain").
const INTERESTING_SUFFIX = ['_log', '_ore', '_stem'];
const INTERESTING = new Set([
  'crafting_table', 'furnace', 'blast_furnace', 'smoker', 'chest', 'barrel', 'bed', 'water', 'lava', 'sand', 'gravel', 'clay',
  'sugar_cane', 'wheat', 'carrots', 'potatoes', 'beetroots', 'pumpkin', 'melon', 'bee_nest', 'obsidian', 'nether_portal',
  'ancient_debris', 'amethyst_cluster', 'spawner', 'bookshelf', 'enchanting_table', 'anvil', 'cobweb', 'hay_block',
  'sweet_berry_bush', 'cactus', 'bamboo', 'glowstone', 'nether_wart', 'end_portal_frame', 'raw_iron_block',
  'farmland', 'lever', 'redstone_lamp', 'repeater', 'comparator', 'redstone_wire', 'redstone_torch', 'piston', 'sticky_piston', 'observer', 'redstone_ore', 'deepslate_redstone_ore',
]);
export const UTILITY = new Set(['crafting_table', 'furnace', 'blast_furnace', 'smoker', 'chest', 'barrel', 'enchanting_table', 'anvil']);

export function isInteresting(name: string): boolean {
  return INTERESTING.has(name) || name.endsWith('_bed') || INTERESTING_SUFFIX.some(s => name.endsWith(s));
}

// The cell somebody's feet are in: on soul sand, a path, farmland or a slab that is the one above the block itself.
export const standingCell = (p: { x: number; y: number; z: number }) => new Vec3(Math.floor(p.x), Math.floor(p.y) + (p.y - Math.floor(p.y) > 0.1 ? 1 : 0), Math.floor(p.z));
export const standsAt = (bot: Bot) => bot.entity.onGround ? standingCell(bot.entity.position) : bot.entity.position.offset(0, 0.01, 0).floored();

// Full blocks that lie about everywhere and are good for nothing better than to stand on or to close a hole with; and
// those that make a building, spared until there is a stack of them. Nothing that falls: a gravel bridge drops out from
// under the feet.
export const JUNK = ['dirt', 'netherrack', 'cobbled_deepslate', 'end_stone', 'andesite', 'diorite', 'granite', 'tuff', 'blackstone', 'basalt'];
export const MASONRY = ['cobblestone', 'nether_bricks', 'stone'];
export const SPARE = [...MASONRY, ...JUNK.slice(2), 'dirt', 'netherrack'];   // (the soft ones last: a ghast's fireball goes through them)

// The library looks for blocks in an octahedron of sections: along a diagonal it gets little more than half as far as it
// was asked to, and says there is nothing. It also goes through every cell of a section that is nothing but air. This
// search takes the loaded sections by their distance, and stops when nothing nearer can come.
export function searchByDistance(bot: Bot) {
  bot.findBlocks = ((o: any) => {
    const types = typeof o.matching === 'function' ? null : new Set([o.matching].flat());
    const match = (b: any) => !!b && (types ? types.has(b.type) : !!o.matching(b));
    const extra = typeof o.useExtraInfo === 'function' ? o.useExtraInfo : null;
    const at: Vec3 = (o.point ?? bot.entity.position).floored(), max = o.maxDistance || 16, count = o.count || 1, low = (bot.game as any)?.minY ?? 0;
    const gap = (v: number, from: number) => Math.max(from - v, v - from - 15, 0);
    const near: { d: number; x: number; y: number; z: number; data: any }[] = [];
    for (let x = (at.x - max) >> 4; x <= (at.x + max) >> 4; x++) for (let z = (at.z - max) >> 4; z <= (at.z + max) >> 4; z++) {
      const flat = Math.hypot(gap(at.x, x * 16), gap(at.z, z * 16));
      if (flat > max) continue;
      for (const [i, section] of (((bot.world as any).getColumn(x, z)?.sections ?? []) as any[]).entries()) {
        const y = low + i * 16, d = Math.hypot(flat, gap(at.y, y));
        if (section && d <= max) near.push({ d, x: x * 16, y, z: z * 16, data: section.data });
      }
    }
    near.sort((a, b) => a.d - b.d);
    const wanted = new Map<number, boolean>();   // by block state (unless what is asked for is not in the state)
    let out: { p: Vec3; d: number }[] = [];
    for (const { d, x, y, z, data } of near) {
      if (out.length >= count) {
        out = out.sort((a, b) => a.d - b.d).slice(0, count);
        if (out[count - 1].d <= d) break;
      }
      const kinds: number[] | undefined = data.palette ?? (data.value === undefined ? undefined : [data.value]);
      if (kinds?.every(k => wanted.get(k) === false)) continue;
      for (let i = 0; i < 4096; i++) {
        const state = data.get(i);
        if (wanted.get(state) === false) continue;
        const p = new Vec3(x + (i & 15), y + (i >> 8), z + ((i >> 4) & 15)), b = bot.blockAt(p, !!o.useExtraInfo), is = match(b);
        if (o.useExtraInfo !== true && b) wanted.set(state, is);
        const far = p.distanceTo(at);
        if (is && far <= max && (!extra || extra(b))) out.push({ p, d: far });
      }
    }
    return out.sort((a, b) => a.d - b.d).slice(0, count).map(h => h.p);
  }) as Bot['findBlocks'];
}

export interface BlockGroup { name: string; count: number; nearest: Vec3; dist: number }

// A single shoreline or dune can exhaust findBlocks' entire nearest-block sample.
const BULK = new Set(['sand', 'gravel', 'water', 'lava', 'clay']);

// Groups nearby interesting blocks by name, nearest first. Water/lava are only counted when they are sources.
export function scanBlocks(bot: Bot, radius = 48, filter: (name: string) => boolean = isInteresting): BlockGroup[] {
  const reg = bot.registry;
  const ids = new Set<number>();
  for (const b of reg.blocksArray) if (filter(b.name)) ids.add(b.id);
  const me = bot.entity.position;
  const limit = 3000;
  const sample = (types: Set<number>) => bot.findBlocks({
    matching: (b: any) => types.has(b.type), maxDistance: radius, count: limit,
  });
  const positions = sample(ids);
  if (positions.length === limit && filter === isInteresting) {
    const sparse = new Set(reg.blocksArray.filter(b => ids.has(b.id) && !BULK.has(b.name)).map(b => b.id));
    const seen = new Set(positions.map(p => p.toString()));
    for (const p of sample(sparse)) if (!seen.has(p.toString())) positions.push(p);
  }
  const groups = new Map<string, BlockGroup>();
  for (const p of positions) {
    const b = bot.blockAt(p);
    if (!b) continue;
    let name = b.name;
    if ((name === 'water' || name === 'lava') && (b as any).metadata !== 0) continue;
    if (name.endsWith('_bed')) name = 'bed';
    const d = p.distanceTo(me);
    const g = groups.get(name);
    if (!g) groups.set(name, { name, count: 1, nearest: p, dist: d });
    else { g.count++; if (d < g.dist) { g.dist = d; g.nearest = p; } }
  }
  return [...groups.values()].sort((a, b) => a.dist - b.dist);
}

// Keep one sighting per newly encountered type between the two endpoint scans.
export function routeSightings(bot: Bot, initial: Set<string>) {
  let last = bot.entity.position.clone();
  let lastEntities = last;
  const found = new Map<string, Vec3>();
  const animals = new Map<string, Vec3>();
  function nearbyAnimals() {
    return Object.values(bot.entities ?? {}).filter(e => e.isValid !== false && e.name && e.position &&
      (['animal', 'passive'].includes(e.type) || e.kind === 'Passive mobs') &&
      !isHostile(e) && e.position.distanceTo(bot.entity.position) <= 32);
  }
  return {
    sample() {
      if (lastEntities.distanceTo(bot.entity.position) >= 12) {
        lastEntities = bot.entity.position.clone();
        for (const e of nearbyAnimals()) animals.set(e.name!, e.position.floored());
      }
      if (last.distanceTo(bot.entity.position) < 32) return;
      last = bot.entity.position.clone();
      const groups = scanBlocks(bot, 36, n => isInteresting(n) && !BULK.has(n));
      for (const g of groups) if (!initial.has(g.name)) found.set(g.name, g.nearest);
    },
    passed(current: BlockGroup[]) {
      const nearby = new Set(current.map(g => g.name));
      const blocks = [...found].filter(([name]) => !nearby.has(name)).slice(0, 8)
        .map(([name, pos]) => `${name} ${fmtPos(pos)}`).join(', ');
      const currentAnimals = new Set(nearbyAnimals().map(e => e.name));
      const seen = [...animals].filter(([name]) => !currentAnimals.has(name)).slice(0, 5)
        .map(([name, pos]) => `${name} ${fmtPos(pos)}`).join(', ');
      return [blocks, seen && `last seen (may have moved): ${seen}`].filter(Boolean).join('; ');
    },
  };
}

// item name -> count
export function inventoryCounts(bot: Bot): Map<string, number> {
  const m = new Map<string, number>();
  // While a container is open, its player slots receive inventory updates.
  // Window.items() excludes the container itself. Offhand stays in slot 45.
  for (const it of (bot.currentWindow ?? bot.inventory).items()) m.set(it.name, (m.get(it.name) ?? 0) + it.count);
  // the item on the cursor/offhand is not in items(); offhand slot 45
  const off = bot.inventory.slots[45];
  if (off) m.set(off.name, (m.get(off.name) ?? 0) + off.count);
  return m;
}

export function countItem(bot: Bot, name: string): number {
  return inventoryCounts(bot).get(name) ?? 0;
}

export function freeSlots(bot: Bot): number {
  return (bot.currentWindow ?? bot.inventory).emptySlotCount();
}

// An empty hand. The library throws what is held on the ground when the bag is full (a diamond pickaxe, once): then
// anything will do that does not wear.
export async function emptyHand(bot: Bot): Promise<void> {
  if (!bot.heldItem) return;
  if (bot.inventory.emptySlotCount() > 0) return void await bot.unequip('hand').catch(() => {});
  const others = Array.from({ length: 9 }, (_, n) => n).filter(n => bot.inventory.slots[36 + n]?.type !== bot.heldItem!.type);
  const i = others.find(n => !(bot.inventory.slots[36 + n] as any)?.maxDurability) ?? others[0];
  if (i !== undefined) bot.setQuickBarSlot(i);
}

// Resolve loose names a client may use: "log"/"wood" -> any *_log, "planks" -> any *_planks, "stone" ore names.
// item -> blocks that drop it (cobblestone <- stone, raw_iron <- iron_ore, flint <- gravel)
const sourcesCache = new WeakMap<object, Map<string, string[]>>();
function dropSources(bot: Bot): Map<string, string[]> {
  let m = sourcesCache.get(bot.registry);
  if (m) return m;
  m = new Map();
  for (const b of bot.registry.blocksArray as any[]) {
    for (const d of (b.drops ?? []) as any[]) {
      const it = bot.registry.items[typeof d === 'number' ? d : d?.drop?.id ?? d?.id];
      if (!it || it.name === b.name) continue;
      const l = m.get(it.name) ?? [];
      l.push(b.name); m.set(it.name, l);
    }
  }
  sourcesCache.set(bot.registry, m);
  return m;
}

export function resolveBlockNames(bot: Bot, name: string): string[] {
  const reg = bot.registry;
  const n = name.toLowerCase().trim().replace(/^minecraft:/, '').replace(/\s+/g, '_');
  // items that come from mining other blocks: prefer the natural source blocks
  const natural: Record<string, string[]> = { cobblestone: ['stone', 'cobblestone'], cobbled_deepslate: ['deepslate', 'cobbled_deepslate'], raw_iron: ['iron_ore', 'deepslate_iron_ore'], raw_gold: ['gold_ore', 'deepslate_gold_ore'], raw_copper: ['copper_ore', 'deepslate_copper_ore'] };
  if (natural[n]) return natural[n];
  if (!reg.blocksByName[n] && dropSources(bot).has(n)) {
    const src = dropSources(bot).get(n)!.filter(b => !b.includes('_slab') && !b.includes('_stairs') && !b.startsWith('infested') && !b.includes('potted'));
    if (src.length) return src.slice(0, 6);
  }
  if (reg.blocksByName[n]) {
    if (n.endsWith('_ore') && !n.startsWith('deepslate_') && reg.blocksByName['deepslate_' + n]) return [n, 'deepslate_' + n];
    return [n];
  }
  const aliases: Record<string, string> = { wood: '_log', log: '_log', logs: '_log', tree: '_log', planks: '_planks', leaves: '_leaves', wool: '_wool' };
  const suffix = aliases[n] ?? (n.endsWith('s') && reg.blocksByName[n.slice(0, -1)] ? null : null);
  if (suffix) return reg.blocksArray.map((b: any) => b.name).filter((x: string) => x.endsWith(suffix) && !x.startsWith('stripped_') && !x.includes('potted'));
  if (n.endsWith('s') && reg.blocksByName[n.slice(0, -1)]) return [n.slice(0, -1)];
  // crop items whose block is the plural (beetroot -> beetroots, potato -> potatoes); drop tables list only the seeds
  for (const p of [n + 's', n + 'es']) if (reg.blocksByName[p]) return [p];
  // items whose block has another name: e.g. "iron" -> iron_ore, "coal" -> coal_ore, "diamond" -> diamond_ore
  if (reg.blocksByName[n + '_ore']) return [n + '_ore', 'deepslate_' + n + '_ore'].filter(x => reg.blocksByName[x]);
  return [];
}

export function resolveItemName(bot: Bot, name: string): string | null {
  const reg = bot.registry;
  const n = name.toLowerCase().trim().replace(/^minecraft:/, '').replace(/\s+/g, '_');
  if (reg.itemsByName[n]) return n;
  if (n.endsWith('s') && reg.itemsByName[n.slice(0, -1)]) return n.slice(0, -1);
  if (n.endsWith('es') && reg.itemsByName[n.slice(0, -2)]) return n.slice(0, -2);
  return null;
}

export function fmtPos(p: { x: number; y: number; z: number }): string {
  return `(${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)})`;
}

export function daylightPhase(t: number) {
  return t < 12000 ? 'day' : t < 13000 ? 'dusk' : t < 23000 ? 'night' : 'dawn';
}

export function timePhase(bot: Bot): string {
  const t = bot.time?.timeOfDay ?? 0;
  const phase = daylightPhase(t);
  if (phase === 'day') {
    const stage = t < 4000 ? 'morning' : t < 8000 ? 'midday' : t < 10800 ? 'afternoon' : 'late afternoon';
    const left = 12000 - t;
    return `day (${stage}), ${Math.ceil(left / 120)}% daylight remaining (~${Math.ceil(left / 20)} s before dusk)`;
  }
  if (phase === 'dusk') return 'dusk, night in <1 min';
  if (phase === 'night') return `night (mobs spawn in darkness), day in ~${Math.max(1, Math.round((24000 - t) / 1200))} min`;
  return 'dawn, day in <1 min (zombies and skeletons do not burn until the sun is up)';
}

export function isNight(bot: Bot): boolean {
  const t = bot.time?.timeOfDay ?? 0;
  return daylightPhase(t) === 'night';
}

export function vec(p: { x: number; y: number; z: number }): Vec3 { return new Vec3(p.x, p.y, p.z); }

// short danger notes shown next to hostile mobs in observations (world knowledge, not behavior)
export const DANGER: Record<string, string> = {
  creeper: 'explodes ~3m, keep away', skeleton: 'shoots arrows', stray: 'arrows+slowness', bogged: 'poison arrows',
  witch: 'throws potions, strong', spider: 'jumps, climbs walls', cave_spider: 'poison', drowned: 'may throw tridents',
  phantom: 'dives from the sky, sleep to avoid', enderman: 'ANGRY at you, very strong, teleports; cannot reach 3 blocks up or under a roof 2 high', zombified_piglin: 'ANGRY at you, and all of them near it', pillager: 'crossbow',
  vindicator: 'axe, very strong', warden: 'deadly, avoid', slime: 'splits', blaze: 'fireballs', ghast: 'fireballs from afar',
};

// The clouds that dragon's breath and thrown potions leave on the ground. They grow and shrink: what counts is how far
// it is to their edge (below 0 = in it). They are half a block high: whoever stands above one is not in it.
// How far a place (feet) is from the inside of a cloud: it is half a block high, so one is also out of it above it.
export function cloudEdge(c: { entity: any; radius: number }, at: { x: number; y: number; z: number }): number {
  const p = c.entity.position, side = Math.hypot(p.x - at.x, p.z - at.z) - c.radius, over = Math.max(p.y - at.y - 1.8, at.y - p.y - 0.5);
  return over > 0 ? Math.hypot(Math.max(0, side), over) : side;
}
export function clouds(bot: Bot): { entity: any; radius: number; edge: number }[] {
  const me = bot.entity.position;
  return Object.values(bot.entities).filter((e: any) => e.name === 'area_effect_cloud' && e.isValid !== false && Math.abs(e.position.y - me.y) < 6).map((e: any) => {
    const c = { entity: e, radius: typeof e.metadata?.[8] === 'number' ? e.metadata[8] : 3 };
    return { ...c, edge: cloudEdge(c, me) };
  }).sort((a, b) => a.edge - b.edge);
}

export const FACES = [new Vec3(0, -1, 0), new Vec3(0, 1, 0), new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];

// A full cube may have an exposed face even when terrain hides its center.
// Before placement the ray may reach the empty cell without hitting a block.
export function visibleFace(bot: Bot, p: Vec3, empty = false): boolean {
  const eye = bot.entity.position.offset(0, 1.62, 0);
  const center = p.offset(0.5, 0.5, 0.5);
  for (const face of FACES) {
    if (eye.minus(center).dot(face) <= 0.5) continue;
    const delta = center.plus(face.scaled(0.49)).minus(eye);
    const distance = delta.norm();
    if (distance > 4.2) continue;
    const hit = bot.world.raycast(eye, delta.normalize(), distance) as unknown as { position: Vec3 } | null;
    if (hit ? hit.position.equals(p) : empty) return true;
  }
  return false;
}
