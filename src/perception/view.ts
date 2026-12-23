import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { fmtPos } from './world.ts';

// Text views of the world: what an eye would see from above or in slices.
// Same axes as blueprints: rows go SOUTH (+z), columns go EAST (+x); north is up.

const FIXED: Record<string, string> = {
  air: '.', cave_air: '.', water: '~', lava: '!', grass_block: 'g', dirt: 'd', coarse_dirt: 'd', sand: 's', gravel: 'v',
  stone: 'r', deepslate: 'r', andesite: 'r', diorite: 'r', granite: 'r', tuff: 'r', farmland: 'f', snow: '*', snow_block: '*', ice: 'i',
  short_grass: ',', tall_grass: ',', fern: ',', large_fern: ',',
};
// properties worth showing (redstone, crops, doors...)
const STATEFUL = /end_portal_frame|repeater|comparator|lever|_button|redstone_lamp|redstone_wire|redstone_torch|piston|observer|_door$|_trapdoor$|_fence_gate$|wheat|carrots|potatoes|beetroots|hopper|_stairs$|_slab$|daylight_detector|target|note_block|_log$|furnace|chest|_bed$/;
const SKIP_PROPS = new Set(['waterlogged', 'shape', 'north', 'south', 'east', 'west', 'occupied', 'part', 'instrument', 'note', 'locked', 'enabled']);

class Legend {
  map = new Map<string, string>();
  private pool = 'ABCDEFGHJKLMNOPQRSTUVWXYZabcehjkmnopqtuwxyz0123456789#$%&+=?';
  private i = 0;
  key(b: any): string {
    if (!b) return '?';
    let k = b.name;
    if (STATEFUL.test(b.name)) {
      const p = b.getProperties?.() ?? {};
      const kv = Object.keys(p).filter(x => !SKIP_PROPS.has(x)).map(x => `${x}=${p[x]}`);
      if (b.name === 'redstone_wire') k += `[power=${p.power}]`;
      else if (kv.length) k += `[${kv.join(',')}]`;
    }
    return k;
  }
  char(b: any): string {
    const k = this.key(b);
    if (FIXED[k]) return FIXED[k];
    if (/_leaves$/.test(k)) return '%';
    let c = this.map.get(k);
    if (!c) { c = this.pool[this.i++] ?? '?'; this.map.set(k, c); }
    return c;
  }
  render(used: Set<string>): string {
    const fixed = Object.entries(FIXED).filter(([, c]) => used.has(c)).reduce((m, [n, c]) => { if (!m.has(c)) m.set(c, n); return m; }, new Map<string, string>());
    const parts = [...fixed].map(([c, n]) => `${c}=${n}`);
    if (used.has('%')) parts.push('%=leaves');
    for (const [k, c] of this.map) if (used.has(c)) parts.push(`${c}=${k}`);
    return parts.join(', ');
  }
}

function heightChar(d: number): string {
  if (d >= 0 && d <= 9) return String(d);
  if (d < 0 && d >= -9) return 'abcdefghi'[-d - 1];
  return d > 9 ? '^' : 'v';
}

// Top-down view: the surface block of each column and its height relative to `center.y`.
export function topView(bot: Bot, center: Vec3, radius: number): string {
  const r = Math.max(3, Math.min(radius, 16));
  const lg = new Legend(), used = new Set<string>();
  const surf: string[] = [], hgt: string[] = [];
  const me = bot.entity.position.floored();
  const players = new Map<string, string>();
  for (const e of Object.values(bot.entities)) if (e.type === 'player' && e !== bot.entity) players.set(`${Math.floor(e.position.x)},${Math.floor(e.position.z)}`, 'P');
  for (let z = center.z - r; z <= center.z + r; z++) {
    let s = '', h = '';
    for (let x = center.x - r; x <= center.x + r; x++) {
      // scan down from +6: anything solid up there is a wall/cliff/overhang ('^'), not a surface to stand on
      let top: any = null, ty = 0;
      for (let y = center.y + 6; y >= center.y - 16; y--) {
        const b = bot.blockAt(new Vec3(x, y, z));
        if (b && b.name !== 'air' && b.name !== 'cave_air' && b.name !== 'void_air') { top = b; ty = y; break; }
      }
      if (top && ty === center.y + 6) ty = center.y + 99;
      let c = top ? lg.char(top) : ' ';
      if (x === me.x && z === me.z) c = '@';
      else if (players.has(`${x},${z}`)) c = 'P';
      used.add(c); s += c; h += top ? heightChar(ty - center.y) : ' ';
    }
    surf.push(s); hgt.push(h);
  }
  return [`top view centered at ${fmtPos(center)}, north is up; columns x=${center.x - r}..${center.x + r} (east →), rows z=${center.z - r}..${center.z + r} (south ↓); @=you, P=player`,
    'surface block:', ...surf,
    `surface height relative to y=${center.y} (0-5 = +0..+5, a-i = -1..-9, ^ = a wall/cliff 6+ higher, v lower):`, ...hgt,
    `legend: ${lg.render(used)}`, tallThings(bot, center, r)].filter(Boolean).join('\n');
}

// Things that rise far above the view (towers, farms, tall builds), which a top view only shows as '^'.
// Trees are left out. Each group of neighbouring tall columns is named with its extent, height and materials.
export function tallThings(bot: Bot, center: Vec3, r: number): string {
  const TREE = /_leaves$|_log$|^air$|^cave_air$|^void_air$|vine$/;
  const tops = new Map<string, number>();
  for (let x = center.x - r; x <= center.x + r; x++) for (let z = center.z - r; z <= center.z + r; z++) {
    for (let y = Math.min(center.y + 120, 319); y >= center.y + 8; y--) {
      const b = bot.blockAt(new Vec3(x, y, z));
      if (b && !TREE.test(b.name)) { tops.set(`${x},${z}`, y); break; }
    }
  }
  const seen = new Set<string>(), out: string[] = [];
  for (const k of tops.keys()) {
    if (seen.has(k)) continue;
    const cols: string[] = [], q = [k]; seen.add(k);
    while (q.length) { const c = q.pop()!; cols.push(c); const [x, z] = c.split(',').map(Number);
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]) { const n = `${x + dx},${z + dz}`; if (tops.has(n) && !seen.has(n)) { seen.add(n); q.push(n); } } }
    const xs = cols.map(c => Number(c.split(',')[0])), zs = cols.map(c => Number(c.split(',')[1]));
    const top = Math.max(...cols.map(c => tops.get(c)!));
    const mats = new Map<string, number>();
    for (const c of cols) { const [x, z] = c.split(',').map(Number);
      for (let y = tops.get(c)!; y >= center.y; y -= 2) { const n = bot.blockAt(new Vec3(x, y, z))?.name; if (n && !TREE.test(n)) mats.set(n, (mats.get(n) ?? 0) + 1); } }
    const m = [...mats].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([n]) => n).join(', ');
    out.push(`x=${Math.min(...xs)}..${Math.max(...xs)} z=${Math.min(...zs)}..${Math.max(...zs)} up to y=${top} (${top - center.y} above), made of ${m}`);
  }
  if (!out.length) return '';
  return `tall builds rising 8+ blocks above y=${center.y} (look mode=side through one to see its inside):\n${out.slice(0, 6).join('\n')}`;
}

// A vertical slice through (x, z), top row first: towers, shafts, farms and cliffs seen from the side.
// axis "x" cuts west→east at this z, axis "z" cuts north→south at this x. Repeated rows are folded.
export function sideView(bot: Bot, center: Vec3, axis: 'x' | 'z', half = 12, below = 8, above = 64): string {
  half = Math.max(3, Math.min(half, 16));
  const lg = new Legend(), used = new Set<string>();
  const me = bot.entity.position.floored();
  const yTop = Math.min(center.y + Math.min(above, 120), 319), yBot = Math.max(center.y - Math.min(below, 32), -64);
  const rows: { y: number; s: string }[] = [];
  for (let y = yTop; y >= yBot; y--) {
    let s = '';
    for (let i = -half; i <= half; i++) {
      const p = axis === 'x' ? new Vec3(center.x + i, y, center.z) : new Vec3(center.x, y, center.z + i);
      let c = lg.char(bot.blockAt(p));
      if (p.x === me.x && p.z === me.z && (y === me.y || y === me.y + 1)) c = '@';
      s += c;
    }
    rows.push({ y, s });
  }
  while (rows.length > 1 && /^\.+$/.test(rows[0].s)) rows.shift();   // empty sky
  const out: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    let j = i; while (j + 1 < rows.length && rows[j + 1].s === rows[i].s) j++;
    for (const ch of rows[i].s) used.add(ch);
    out.push(`${rows[i].s}  y=${rows[i].y}${j > i ? `..${rows[j].y} (${j - i + 1} rows the same)` : ''}${rows[i].y === me.y ? ' (your feet)' : ''}`);
    i = j;
  }
  const dir = axis === 'x' ? `columns x=${center.x - half}..${center.x + half} (west → east) at z=${center.z}` : `columns z=${center.z - half}..${center.z + half} (north → south) at x=${center.x}`;
  return [`side view (vertical slice), top row first; ${dir}; @=you`, ...out, `legend: ${lg.render(used)}`].join('\n');
}

// Horizontal slices of a box, one per y, bottom first (the same layout as blueprint layers).
export function layerView(bot: Bot, a: Vec3, b: Vec3): string {
  const min = new Vec3(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.min(a.z, b.z));
  const max = new Vec3(Math.max(a.x, b.x), Math.max(a.y, b.y), Math.max(a.z, b.z));
  if (max.x - min.x > 23 || max.z - min.z > 23 || max.y - min.y > 15) return 'box too large for layers (max 24 x 16 x 24); look at a part of it';
  if ([min, max].every(p => !bot.blockAt(p))) return `the terrain at ${fmtPos(min)}..${fmtPos(max)} is not loaded: it is ${Math.round(min.distanceTo(bot.entity.position))}m away, go nearer first`;
  const lg = new Legend(), used = new Set<string>();
  const me = bot.entity.position.floored();
  const out = [`layers of ${fmtPos(min)}..${fmtPos(max)}: bottom layer first; in each layer rows are z=${min.z}..${max.z} (south ↓), columns x=${min.x}..${max.x} (east →); @=you`];
  for (let y = min.y; y <= max.y; y++) {
    out.push(`y=${y}${y === me.y ? ' (your feet)' : ''}:`);
    for (let z = min.z; z <= max.z; z++) {
      let s = '';
      for (let x = min.x; x <= max.x; x++) {
        let c = lg.char(bot.blockAt(new Vec3(x, y, z)));
        if (x === me.x && z === me.z && (y === me.y || y === me.y + 1)) c = '@';
        used.add(c); s += c;
      }
      out.push(s);
    }
  }
  out.push(`legend: ${lg.render(used)}`);
  return out.join('\n');
}

const NOT_GROUND = /_leaves$|_log$|^water$|^lava$|^air$|^cave_air$|^short_grass$|^tall_grass$|^fern$|^large_fern$|^snow$|_flower|^poppy$|^dandelion$|bush|^vine$|_sapling$/;
const OBSTACLE = /_log$|_leaves$/;

// Candidate building sites: w x l rectangles of near-level ground. Reports how much leveling each needs.
export function findFlat(bot: Bot, w: number, l: number, center: Vec3, radius = 32): string {
  w = Math.max(2, Math.min(w, 24)); l = Math.max(2, Math.min(l, 24)); radius = Math.max(8, Math.min(radius, 48));
  const n = radius * 2 + 1;
  const H = new Int32Array(n * n).fill(-9999);
  const bad = new Uint8Array(n * n), tree = new Uint8Array(n * n);
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    const x = center.x - radius + i, z = center.z - radius + j;
    for (let y = center.y + 16; y >= center.y - 20; y--) {
      const b = bot.blockAt(new Vec3(x, y, z));
      if (!b) { bad[i * n + j] = 1; break; }
      if (OBSTACLE.test(b.name)) tree[i * n + j] = 1;
      if (b.name === 'water' || b.name === 'lava') { bad[i * n + j] = 1; H[i * n + j] = y; break; }
      if (!NOT_GROUND.test(b.name) && b.boundingBox === 'block') { H[i * n + j] = y; break; }
    }
  }
  const cands: { x: number; z: number; y: number; fill: number; cut: number; trees: number; cost: number }[] = [];
  for (let i = 0; i + w <= n; i++) for (let j = 0; j + l <= n; j++) {
    const hs: number[] = []; let trees = 0, ok = true;
    for (let a = 0; a < w && ok; a++) for (let c = 0; c < l; c++) {
      const k = (i + a) * n + j + c;
      if (bad[k] || H[k] === -9999) { ok = false; break; }
      hs.push(H[k]); trees += tree[k];
    }
    if (!ok) continue;
    const counts = new Map<number, number>(); for (const h of hs) counts.set(h, (counts.get(h) ?? 0) + 1);
    const level = [...counts].sort((a, b) => b[1] - a[1])[0][0];
    let fill = 0, cut = 0; for (const h of hs) { if (h < level) fill += level - h; else cut += h - level; }
    const x = center.x - radius + i, z = center.z - radius + j;
    const dist = Math.hypot(x + w / 2 - center.x, z + l / 2 - center.z);
    cands.push({ x, z, y: level + 1, fill, cut, trees, cost: fill + cut + trees * 0.5 + dist * 0.05 });
  }
  if (!cands.length) return `no ${w}x${l} site without water within ${radius} blocks of ${fmtPos(center)}`;
  cands.sort((a, b) => a.cost - b.cost);
  const picked: typeof cands = [];
  for (const c of cands) {
    if (picked.some(p => Math.abs(p.x - c.x) < w && Math.abs(p.z - c.z) < l)) continue;
    picked.push(c);
    if (picked.length === 3) break;
  }
  return `${w}x${l} building sites (x=east, z=south), best first:\n` + picked.map((c, k) =>
    `${k + 1}. origin (${c.x},${c.y},${c.z}) to (${c.x + w - 1},${c.y},${c.z + l - 1}) (stand on y=${c.y - 1}, build from y=${c.y}): ${c.fill === 0 && c.cut === 0 ? 'already level' : `needs ${c.fill} blocks of fill and ${c.cut} dug`}${c.trees ? `, ${c.trees} columns with trees` : ''}, ${Math.round(Math.hypot(c.x - center.x, c.z - center.z))}m away`).join('\n');
}
