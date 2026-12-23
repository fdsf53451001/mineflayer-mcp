import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { isBuilt } from '../body/body.ts';
import { fmtPos, standsAt } from './world.ts';

// Is the room behind a door closed? Flood fill the air from each side of the door; a side whose air reaches far
// away is open. For a roofed side that is open, follow the shortest way out and name where it leaves the roofed part.
const H = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
const N6 = [...H, new Vec3(0, 1, 0), new Vec3(0, -1, 0)];

export function roomCheck(bot: Bot, doorPos: Vec3): string {
  let d = doorPos;
  const b = bot.blockAt(d);
  if (!b || !/_door$/.test(b.name)) return '';
  if ((b.getProperties() as any).half === 'upper') d = d.offset(0, -1, 0);
  const passable = (p: Vec3) => { const k = bot.blockAt(p); return !!k && k.boundingBox === 'empty' && !/_door$/.test(k.name); };
  const roofed = (p: Vec3) => { for (let y = 1; y <= 6; y++) if (bot.blockAt(p.offset(0, y, 0))?.boundingBox === 'block') return true; return false; };
  const facing = (bot.blockAt(d)?.getProperties() as any)?.facing;
  const sides = facing === 'east' || facing === 'west' ? [H[0], H[1]] : [H[2], H[3]];
  const notes: string[] = [];
  for (const s of sides) {
    let start = d.plus(s);
    if (!passable(start)) start = start.offset(0, 1, 0);
    if (!passable(start) || !roofed(start)) continue;   // the outside (open sky) or a blocked side
    const parent = new Map<string, string | null>([[`${start}`, null]]);
    const q = [start];
    let out: Vec3 | null = null;
    for (let i = 0; i < q.length && !out; i++) {
      const c = q[i];
      for (const n of N6) {
        const p = c.plus(n), k = `${p}`;
        if (parent.has(k) || !passable(p)) continue;
        parent.set(k, `${c}`);
        if (Math.abs(p.x - d.x) > 14 || Math.abs(p.z - d.z) > 14 || p.y - d.y > 10 || d.y - p.y > 3 || parent.size > 2500) { out = p; break; }
        q.push(p);
      }
    }
    if (!out) {
      const floor = new Set(q.map(c => `${c.x},${c.z}`)).size;
      // glass in the walls around the room's air (trapdoors or planks in a window opening are not windows)
      const glass = new Set<string>();
      for (const c of q) for (const n of H) { const w = c.plus(n); if (/glass/.test(bot.blockAt(w)?.name ?? '')) glass.add(`${w}`); }
      notes.push(`room behind the door at ${fmtPos(d)} is closed (floor ${floor} cells, ${glass.size ? `${glass.size} glass window blocks` : 'no glass windows'})`);
      continue;
    }
    // walk back from the outside: the first roofed cell is where the room opens
    const path: Vec3[] = [];
    for (let k: string | null | undefined = `${out}`; k; k = parent.get(k)) path.push(new Vec3(...(k.slice(1, -1).split(',').map(Number) as [number, number, number])));
    path.reverse();
    const firstOpen = path.findIndex(p => !roofed(p));
    const leak = firstOpen > 0 ? path[firstOpen - 1] : path[Math.max(0, path.length - 2)];
    const via = firstOpen >= 0 ? path[firstOpen] : out;
    notes.push(`the room behind the door at ${fmtPos(d)} is NOT closed: its air goes out at ${fmtPos(leak)} → ${fmtPos(via)} (a missing wall/roof block there)`);
  }
  // one closed side means the door leads into a closed room (the other side is simply the outside)
  const closed = notes.find(n => / is closed /.test(n));
  return closed ?? notes.join('; ');
}

// Is the pen behind a fence gate closed? A flat flood fill at the gate's level from each side: fences, walls and
// closed gates stop animals (1.5 high); a solid block with air above is just a step. Says where an open pen leaks.
export function penCheck(bot: Bot, gatePos: Vec3): string {
  return inspectPen(bot, gatePos).text;
}

export function inspectPen(bot: Bot, gatePos: Vec3): { text: string; cells?: Set<string>; ids?: Set<number> } {
  const g = bot.blockAt(gatePos);
  if (!g || !/_fence_gate$/.test(g.name)) return { text: '' };
  const tall = (p: Vec3) => {
    const b = bot.blockAt(p);
    if (!b) return false;
    // Evaluate the specified gate as closed, but allow escape through any other open gate.
    if (/_fence_gate$|_door$/.test(b.name)) return p.equals(gatePos) || !b.getProperties().open;
    if (/_fence$|_wall$|iron_bars|_pane$/.test(b.name)) return true;
    return b.boundingBox === 'block' && bot.blockAt(p.offset(0, 1, 0))?.boundingBox === 'block';
  };
  const facing = (g.getProperties() as any).facing;
  const sides = facing === 'east' || facing === 'west' ? [H[0], H[1]] : [H[2], H[3]];
  const results: { closed: boolean; text: string; cells?: Set<string>; ids?: Set<number> }[] = [];
  for (const s of sides) {
    const start = gatePos.plus(s);
    if (tall(start)) continue;
    const parent = new Map<string, string | null>([[`${start}`, null]]);
    const q = [start];
    let out: Vec3 | null = null;
    for (let i = 0; i < q.length && !out; i++) {
      for (const n of H) {
        const p = q[i].plus(n), k = `${p}`;
        if (parent.has(k) || tall(p)) continue;
        parent.set(k, `${q[i]}`);
        if (Math.abs(p.x - gatePos.x) > 16 || Math.abs(p.z - gatePos.z) > 16 || parent.size > 400) { out = p; break; }
        q.push(p);
      }
    }
    if (!out) {
      // which animals are in it, and which are still around outside
      const cells = new Set(q.map(c => `${c.x},${c.z}`));
      const mobs = Object.values(bot.entities).filter(e => (e as any).kind === 'Passive mobs' || ['sheep', 'cow', 'pig', 'chicken', 'goat', 'horse', 'rabbit', 'llama', 'donkey', 'mooshroom'].includes(e.name ?? ''));
      const inside = mobs.filter(e => cells.has(`${Math.floor(e.position.x)},${Math.floor(e.position.z)}`) && Math.abs(e.position.y - gatePos.y) <= 1.5);
      const outside = mobs.filter(e => !inside.includes(e) && e.position.distanceTo(gatePos) <= 16);
      const count = (l: typeof mobs) => { const m = new Map<string, number>(); for (const e of l) m.set(e.name ?? '?', (m.get(e.name ?? '?') ?? 0) + 1); return [...m].map(([k, v]) => `${k}×${v}`).join(', '); };
      let t = `the pen behind the gate at ${fmtPos(gatePos)} is closed (${q.length} cells inside); animals inside: ${count(inside) || 'none'}`;
      if (outside.length) t += `; still outside nearby: ${outside.slice(0, 6).map(e => `${e.name} at ${fmtPos(e.position)}`).join(', ')}`;
      results.push({ closed: true, text: t, cells, ids: new Set(inside.map(e => e.id)) });
      continue;
    }
    const path: Vec3[] = [];
    for (let k: string | null | undefined = `${out}`; k; k = parent.get(k)) path.push(new Vec3(...(k.slice(1, -1).split(',').map(Number) as [number, number, number])));
    path.reverse();
    // the gap: a cell of the way out with fences on two opposite sides (a hole in a fence line)
    const gap = path.find(p => (tall(p.offset(1, 0, 0)) && tall(p.offset(-1, 0, 0))) || (tall(p.offset(0, 0, 1)) && tall(p.offset(0, 0, -1))))
      ?? [...path].reverse().find(p => H.some(d => tall(p.plus(d)))) ?? path[0];
    results.push({ closed: false, text: `the area behind the gate at ${fmtPos(gatePos)} is NOT closed: animals get out at ${fmtPos(gap)}` });
  }
  // one closed side is the pen (the other side is the outside)
  return results.find(r => r.closed) ?? { text: results.map(r => r.text).join('; ') };
}


// The cells beside the player and over its head that are not blocks: with four or fewer it stands in a hole or a tunnel.
export function openings(bot: Bot): Vec3[] {
  const f = standsAt(bot);
  return [...H.flatMap(d => [f.plus(d).offset(0, 1, 0), f.plus(d)]), f.offset(0, 2, 0)].filter(p => bot.blockAt(p)?.boundingBox !== 'block');
}

// Report a possible doorway only in the bot's own wall. Never open it implicitly.
export function enclosureHint(bot: Bot) {
  const here = standsAt(bot);
  const walls = H.map(d => here.plus(d));
  if (!walls.every(p => bot.blockAt(p)?.boundingBox === 'block' &&
    bot.blockAt(p.offset(0, 1, 0))?.boundingBox === 'block')) return;
  const enclosed = 'All four sides are blocked at feet and head height.';
  for (const [i, p] of walls.entries()) {
    const upper = p.offset(0, 1, 0);
    if (!isBuilt(bot, p) || !isBuilt(bot, upper)) continue;
    const outside = p.plus(H[i]);
    const floor = bot.blockAt(outside.offset(0, -1, 0));
    if (floor?.boundingBox !== 'block' || /magma|campfire|cactus|powder_snow/.test(floor.name)) continue;
    if (![0, 1].every(y => bot.blockAt(outside.offset(0, y, 0))?.name === 'air')) continue;
    return `${enclosed} If leaving, check for danger. A two-block dig in your own wall from ${fmtPos(p)} to ${fmtPos(upper)} opens onto clear space. Dig the upper block first.`;
  }
  return enclosed;
}
