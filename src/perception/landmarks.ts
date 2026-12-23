// What stands out in terrain the server has just sent (a fortress, a village, a spawner): told once, when it loads, so
// that nobody walks past it for want of the right question. Cheap: only the list of kinds that every 16×16×16 section
// keeps is looked at, and its cells only where one of them is in it.
import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import type { EventBus } from '../body/events.ts';
import { dirTo } from '../body/body.ts';
import { fmtPos } from './world.ts';

const KINDS: Record<string, string> = {
  spawner: 'a mob spawner', trial_spawner: 'trial chambers', bell: 'a village', nether_bricks: 'a nether fortress',
  infested_stone_bricks: 'a stronghold', end_portal_frame: 'an end portal room', sculk_shrieker: 'the deep dark',
  prismarine_bricks: 'an ocean monument', purpur_block: 'an end city',
};

// How far the terrain has been seen, in each direction from here: where a search has not looked yet.
const columns = new WeakMap<Bot, Set<string>>();
const WAYS: Record<string, [number, number]> = { N: [0, -1], NE: [1, -1], E: [1, 0], SE: [1, 1], S: [0, 1], SW: [-1, 1], W: [-1, 0], NW: [-1, -1] };
export function seenFrom(bot: Bot): string {
  const seen = columns.get(bot), dim = String(bot.game?.dimension), me = bot.entity.position;
  if (!seen?.size) return '';
  const far = Object.entries(WAYS).map(([way, [x, z]]) => {
    const l = Math.hypot(x, z);
    let d = 0;
    while (d < 2000 && seen.has(`${dim}:${Math.floor((me.x + x / l * d) / 16)},${Math.floor((me.z + z / l * d) / 16)}`)) d += 16;
    return { way, d };
  }).sort((a, b) => a.d - b.d);
  return `terrain seen so far, from here: ${far.map(f => `${f.way} ${f.d}m`).join(', ')}`;
}

// Places told of before that hold one of these blocks: the terrain they lie in may no longer be loaded.
const places = new WeakMap<Bot, { name: string; dim: string; at: Vec3 }[]>();
export function toldOf(bot: Bot, names: string[]): string {
  const known = (places.get(bot) ?? []).filter(t => names.includes(t.name) && t.dim === String(bot.game?.dimension)).map(t => ({ ...t, d: t.at.distanceTo(bot.entity.position) })).sort((a, b) => a.d - b.d);
  return known.length ? `seen before: ${known.slice(0, 4).map(t => `${t.name} at ${fmtPos(t.at)} ${Math.round(t.d)}m ${dirTo(bot, t.at)}`).join('; ')}. ` : '';
}

// The nearest places of a biome in the loaded terrain; if there is none, what there is instead.
export function findBiome(bot: Bot, want: string): string {
  const me = bot.entity.position, near = new Map<string, { d: number; at: Vec3 }>(), out: { d: number; at: Vec3 }[] = [];
  want = want.toLowerCase().replace(/^minecraft:/, '').trim().replace(/ /g, '_');
  // (caves have biomes of their own: over land it is the one of the surface that is asked for)
  const y = String(bot.game?.dimension).endsWith('overworld') ? 100 : Math.floor(me.y);
  for (let x = -192; x <= 192; x += 8) for (let z = -192; z <= 192; z += 8) {
    const at = new Vec3(Math.floor(me.x) + x, y, Math.floor(me.z) + z), b: any = bot.blockAt(at, false);
    const name = b && bot.registry.biomes[b.biome?.id]?.name, d = Math.hypot(x, z);
    if (!name) continue;
    if (d < (near.get(name)?.d ?? Infinity)) near.set(name, { d, at });
    if (name === want) out.push({ d, at });
  }
  const say = (p: { d: number; at: Vec3 }) => p.d < 8 ? 'here' : `(${p.at.x},${p.at.z}) ${Math.round(p.d)}m ${dirTo(bot, p.at)}`;
  out.sort((a, b) => a.d - b.d);
  const places = out.filter((p, i) => !out.slice(0, i).some(q => q.at.distanceTo(p.at) < 64)).slice(0, 4);
  if (places.length) return `${want}: ${places.map(say).join('; ')} (x,z of its nearest edge; ${out.length * 64} m² of it in the loaded terrain)`;
  const others = [...near].sort((a, b) => a[1].d - b[1].d).map(([n, p]) => `${n} ${say(p)}`).join('; ');
  return `no ${want} in the loaded terrain; there is: ${others}. ${seenFrom(bot)}`;
}

export function watchLandmarks(bot: Bot, ev: EventBus) {
  const seen = new Set<string>();
  columns.set(bot, seen);
  const told: { name: string; dim: string; at: Vec3 }[] = [];
  places.set(bot, told);
  let states: Map<number, string> | undefined;
  bot.on('chunkColumnLoad' as any, (corner: Vec3) => {
    seen.add(`${bot.game?.dimension}:${Math.floor(corner.x / 16)},${Math.floor(corner.z / 16)}`);
    try {
      if (!states) {
        states = new Map();
        for (const name of Object.keys(KINDS)) { const b = bot.registry.blocksByName[name] as any; for (let i = b?.minStateId ?? 0; b && i <= b.maxStateId; i++) states.set(i, name); }
      }
      const column = (bot.world as any).getColumnAt(corner), low = (bot.game as any)?.minY ?? column?.minY ?? 0;
      for (const [i, section] of ((column?.sections ?? []) as any[]).entries()) {
        const kinds: number[] = section?.data?.palette ?? [section?.data?.value];
        for (const name of new Set(kinds.map(k => states!.get(k)).filter(n => !!n) as string[])) {
          const dim = String(bot.game?.dimension);
          if (told.some(t => t.name === name && t.dim === dim && Math.hypot(t.at.x - corner.x, t.at.z - corner.z) < 160)) continue;
          // (a kind stays on the list after the last block of it is gone)
          let at: Vec3 | undefined;
          for (let n = 0; n < 4096 && !at; n++) {
            const p = new Vec3(n & 15, low + i * 16 + (n >> 8), (n >> 4) & 15);
            if (states.get(column.getBlockStateId(p)) === name) at = p.offset(corner.x, 0, corner.z);
          }
          if (!at) continue;
          told.push({ name, dim, at });
          ev.emit('info', `now in the loaded terrain: ${KINDS[name]} (${name} at ${fmtPos(at)})`);
        }
      }
    } catch (err) { console.error('[landmarks]', err); }
  });
}
