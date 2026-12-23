import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { ActionError, type ActionContext } from './runtime.ts';
import { itemForBlock, matches, parseSpec, placeSpec, specText, type BlockSpec } from './orient.ts';
import { placeAt, isReplaceable, doorGap } from './build.ts';
import { digCells, mayDig } from './gather.ts';
import { isBuilt, isNaturalBlock } from '../body/body.ts';
import { countItem, fmtPos } from '../perception/world.ts';
import { layerView } from '../perception/view.ts';

// Blueprint build: layers of character rows + a palette.
// Axes (fixed): layers[0] is the lowest layer at origin.y, each next layer is one block higher;
// in a layer, row r is z = origin.z + r (rows go SOUTH), character c is x = origin.x + c (columns go EAST).
// ' ' = leave as is, '.' = must be air (dug out if needed). Every other character must be in the palette.

export interface BlueprintArgs {
  origin: { x: number; y: number; z: number };
  palette: Record<string, string>;
  layers: string[][];
  clear?: boolean;   // also dig out ' ' cells inside the bounding box (default false)
}

const MAX_CELLS = 1500;
// natural ground (a roof or a ceiling someone built does not make a site underground)
const TERRAIN = /^(stone|deepslate|dirt|grass_block|coarse_dirt|rooted_dirt|podzol|mud|andesite|diorite|granite|tuff|calcite|sand|red_sand|sandstone|red_sandstone|gravel|clay|terracotta|.*_terracotta|snow_block|.*_ore|moss_block|netherrack|basalt|blackstone|end_stone)$/;

export function normalize(bot: Bot, spec: BlockSpec): BlockSpec {
  let { name } = spec;
  const props = { ...spec.props };
  if (!bot.registry.blocksByName[name]) {
    // item names a client may use for blocks
    const alias: Record<string, string> = { redstone: 'redstone_wire', redstone_dust: 'redstone_wire', seeds: 'wheat', wheat_seeds: 'wheat', carrot: 'carrots', potato: 'potatoes', beetroot_seeds: 'beetroots', water_bucket: 'water', lava_bucket: 'lava', string: 'tripwire' };
    if (alias[name]) name = alias[name];
    else if (name.endsWith('s') && bot.registry.blocksByName[name.slice(0, -1)]) name = name.slice(0, -1);
  }
  if (['torch', 'redstone_torch', 'soul_torch'].includes(name) && props.facing && props.facing !== 'up') name = name === 'torch' ? 'wall_torch' : name.replace('_torch', '_wall_torch');
  if (!bot.registry.blocksByName[name]) throw new ActionError(`unknown block "${spec.name}" in palette`);
  // drop properties the block does not have (they are sometimes invented)
  const valid = new Set(((bot.registry.blocksByName[name] as any).states ?? []).map((s: any) => s.name));
  for (const k of Object.keys(props)) if (!valid.has(k)) delete props[k];
  return { name, props };
}

export function readBlueprint(bot: Bot, args: BlueprintArgs) {
  if (!args.origin || !args.layers?.length || !args.palette) throw new ActionError('blueprint needs origin, palette and layers');
  const o = new Vec3(Math.floor(args.origin.x), Math.floor(args.origin.y), Math.floor(args.origin.z));
  const pal = new Map<string, BlockSpec>();
  for (const [ch, s] of Object.entries(args.palette)) {
    if (ch.length !== 1) throw new ActionError(`palette keys must be single characters (got "${ch}")`);
    if (ch === ' ' || ch === '.') continue;
    pal.set(ch, normalize(bot, parseSpec(s)));
  }
  const place: { p: Vec3; spec: BlockSpec }[] = [];
  const air: Vec3[] = [];
  let w = 0, d = 0;
  args.layers.forEach((layer, y) => layer.forEach((row, z) => {
    d = Math.max(d, z + 1); w = Math.max(w, row.length);
    [...row].forEach((ch, x) => {
      const p = o.offset(x, y, z);
      if (ch === '.' || (ch === ' ' && args.clear)) air.push(p);
      else if (ch !== ' ') {
        const spec = pal.get(ch);
        if (!spec) throw new ActionError(`character "${ch}" (layer ${y}, row ${z}, col ${x}) is not in the palette`);
        place.push({ p, spec });
      }
    });
  }));
  if (place.length + air.length > MAX_CELLS) throw new ActionError(`blueprint too large (${place.length + air.length} cells, max ${MAX_CELLS})`, 'split it into parts (e.g. floor+walls, then roof)');
  const box = { from: o, to: o.offset(w - 1, args.layers.length - 1, d - 1) };
  return { place, air, box };
}

// materials needed for the cells that are not already right
export function blueprintNeeds(bot: Bot, place: { p: Vec3; spec: BlockSpec }[]): Map<string, number> {
  const need = new Map<string, number>();
  const doors = new Map(place.filter(c => /_door$/.test(c.spec.name)).map(c => [c.p.toString(), c.spec.name]));
  for (const { p, spec } of place) {
    if (matches(bot, spec, p)) continue;
    if (/_door$/.test(spec.name) && spec.props.half === 'upper') continue;
    // the upper half of a door / bed head is placed together with the lower part
    if (/_door$/.test(spec.name) && doors.get(p.offset(0, -1, 0).toString()) === spec.name) continue;
    const item = itemForBlock(bot, spec.name);
    if (!item) continue;
    need.set(item, (need.get(item) ?? 0) + 1);
  }
  return need;
}

export async function buildBlueprint(ctx: ActionContext, args: BlueprintArgs): Promise<string> {
  const { bot } = ctx;
  const { place, air, box } = readBlueprint(bot, args);
  const flooded = air.filter(p => ['water', 'lava', 'bubble_column'].includes(bot.blockAt(p)?.name ?? ''));
  if (flooded.length) throw new ActionError(
    `blueprint requires air in ${flooded.length} flooded cells, including ${fmtPos(flooded[0])}; nothing was placed`,
    'drain the site or raise the floor above the liquid before building');
  const need = blueprintNeeds(bot, place);
  const missing = [...need].filter(([it, n]) => countItem(bot, it) < n).map(([it, n]) => `${n - countItem(bot, it)} ${it}`);
  if (missing.length) throw new ActionError(`missing materials: ${missing.join(', ')} (needs ${[...need].map(([k, v]) => `${v} ${k}`).join(', ')})`, 'gather/craft them first, or make the design smaller', 'MISSING_RESOURCE');

  // 0) feasibility: cells taken by other blocks, and attachments with nothing under them
  const airSet = new Set(air.map(p => `${p}`)), placeSet = new Set(place.map(c => `${c.p}`));
  // a door is two blocks tall: the design must leave the cell above it free
  const byPos = new Map(place.map(c => [`${c.p}`, c]));
  const lowerDoor = (c: { p: Vec3; spec: BlockSpec }) => /_door$/.test(c.spec.name) && c.spec.props.half !== 'upper' && !/_door$/.test(byPos.get(`${c.p.offset(0, -1, 0)}`)?.spec.name ?? '');
  const blockedDoors = place.filter(c => {
    if (!lowerDoor(c)) return false;
    const above = c.p.offset(0, 1, 0).toString();
    const up = byPos.get(above);
    return airSet.has(above) || (!!up && up.spec.name !== c.spec.name);
  });
  if (blockedDoors.length) {
    throw new ActionError(`design error, nothing was placed: a door is 2 blocks tall but the cell above ${blockedDoors.map(c => `the door at ${fmtPos(c.p)} is ${byPos.get(c.p.offset(0, 1, 0).toString())?.spec.name ?? 'marked as air'}`).join('; ')}`,
      'use the door letter in both layers (lower and upper half) or a space above it');
  }
  // cells holding a block the bot placed itself are its own work: changing the design rebuilds them (dig, then place).
  // A floor goes into the ground: natural ground in the lowest layer makes room for it, and so do leaves and plants
  // anywhere. Anything else (a hillside, the player's blocks) is only removed when the blueprint marks it "."
  const isDoor = (n?: string) => /_door$/.test(n ?? '');
  const lowest = Math.min(...place.map(c => c.p.y));
  const givesWay = (p: Vec3) => { const b = bot.blockAt(p); return !!b && isNaturalBlock(b.name) && mayDig(bot, p) && (p.y === lowest || b.boundingBox === 'empty' || /_leaves$/.test(b.name)); };
  const ownReplace = place.filter(c => !matches(bot, c.spec, c.p) && !isReplaceable(bot.blockAt(c.p)?.name) && !airSet.has(`${c.p}`)
    && (isBuilt(bot, c.p) || givesWay(c.p)) && !(isDoor(c.spec.name) && isDoor(bot.blockAt(c.p)?.name)));
  const ownSet = new Set(ownReplace.map(c => `${c.p}`));
  const conflicts = place.filter(c => !matches(bot, c.spec, c.p) && !isReplaceable(bot.blockAt(c.p)?.name) && !airSet.has(`${c.p}`) && !ownSet.has(`${c.p}`));
  const solidBelow = (p: Vec3) => { const k = `${p.offset(0, -1, 0)}`; const b = bot.blockAt(p.offset(0, -1, 0)); return placeSet.has(k) || (!!b && b.boundingBox === 'block' && !airSet.has(k)); };
  const floating = place.filter(c => (/redstone_wire|repeater|comparator|_pressure_plate|rail|_carpet/.test(c.spec.name) || lowerDoor(c)) && !solidBelow(c.p));
  // the lowest layer must stand on the ground: walls hanging over a gap leave the room open underneath
  const bottom = place.filter(c => c.p.y === box.from.y && !itemForBlock(bot, c.spec.name)?.match(/torch|button|lever|sign|banner|carpet/));
  // only the outline matters: a roof or floor may span air inside as long as its edge rests on walls or ground
  // (a one-block overhang next to a supported cell is fine)
  const inBottom = new Set(bottom.map(c => `${c.p.x},${c.p.z}`));
  const H = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const outline = bottom.filter(c => H.some(([dx, dz]) => !inBottom.has(`${c.p.x + dx},${c.p.z + dz}`)));
  // a cell rests on the ground below it, or on a block beside it that stays (a patch filling a hole in a roof or wall)
  const solidBeside = (p: Vec3) => H.some(([dx, dz]) => { const q = p.offset(dx, 0, dz); const k = `${q}`; const b = bot.blockAt(q); return !placeSet.has(k) && !airSet.has(k) && !!b && b.boundingBox === 'block'; });
  const supported = new Set(bottom.filter(c => solidBelow(c.p) || solidBeside(c.p)).map(c => `${c.p.x},${c.p.z}`));
  const hanging = outline.filter(c => !supported.has(`${c.p.x},${c.p.z}`) && !H.some(([dx, dz]) => supported.has(`${c.p.x + dx},${c.p.z + dz}`)));
  let groundNote = '';
  if (outline.length >= 4 && hanging.length > outline.length * 0.25) {
    const ys = new Map<number, number>();
    for (const c of hanging) for (let y = c.p.y - 1; y > c.p.y - 8; y--) { const b = bot.blockAt(new Vec3(c.p.x, y, c.p.z)); if (b && b.boundingBox === 'block') { ys.set(y, (ys.get(y) ?? 0) + 1); break; } }
    const g = [...ys].sort((a, b) => b[1] - a[1])[0]?.[0];
    groundNote = `${hanging.length} of ${outline.length} edge cells of the lowest layer (y=${box.from.y}) hang over air (e.g. ${hanging.slice(0, 3).map(c => fmtPos(c.p)).join(' ')})` +
      (g != null ? `: the ground there is at y=${g}, so origin.y=${g + 1} puts the design on it (or add a foundation layer)` : '');
  }
  // a design dug into a hill or a cave: most of its columns have terrain above the top layer
  const cols = [...new Set(bottom.map(c => `${c.p.x},${c.p.z}`))];
  const surf = (x: number, z: number) => { for (let y = box.to.y + 4; y > box.to.y; y--) { const b = bot.blockAt(new Vec3(x, y, z)); if (b && b.boundingBox === 'block' && TERRAIN.test(b.name) && !isBuilt(bot, b.position)) return y; } return null; };
  const covered = cols.map(k => { const [x, z] = k.split(',').map(Number); return surf(x, z); }).filter((y): y is number => y != null);
  if (cols.length >= 4 && covered.length > cols.length * 0.5) {
    const tops = cols.map(k => { const [x, z] = k.split(',').map(Number); const c0 = surf(x, z); if (c0 == null) return null; let y = c0; while (y < box.to.y + 40 && !(bot.blockAt(new Vec3(x, y, z))?.boundingBox === 'empty' && bot.blockAt(new Vec3(x, y + 1, z))?.boundingBox === 'empty')) y++; return y - 1; }).filter((y): y is number => y != null);
    const top = tops.sort((a, b) => a - b)[Math.floor(tops.length / 2)];
    groundNote = (groundNote ? groundNote + '; ' : '') + `the site is underground: ${covered.length} of ${cols.length} columns have terrain above the design (surface around y=${top}), so it would be built inside the hill; origin.y=${top + 1} puts it on the surface`;
  }
  if (conflicts.length > Math.max(2, place.length * 0.1) || floating.length || groundNote) {
    const kinds = new Map<string, number>();
    for (const c of conflicts) { const n = bot.blockAt(c.p)?.name ?? '?'; kinds.set(n, (kinds.get(n) ?? 0) + 1); }
    const msg = [`blueprint ${fmtPos(box.from)}..${fmtPos(box.to)} does not fit the site; nothing was placed`];
    if (conflicts.length) msg.push(`${conflicts.length} cells are already taken by ${[...kinds].map(([k, v]) => `${k}×${v}`).join(', ')} (e.g. ${conflicts.slice(0, 4).map(c => fmtPos(c.p)).join(' ')})`);
    if (groundNote) msg.push(groundNote);
    if (floating.length) msg.push(`${floating.length} redstone/rail/door cells have no solid block below (e.g. ${floating.slice(0, 4).map(c => fmtPos(c.p)).join(' ')})`);
    // show the site right away: the terrain from one layer below to two above the design
    const view = layerView(bot, box.from.offset(0, -1, 0), box.to.offset(0, 2, 0));
    throw new ActionError(msg.join('; ') + (view.startsWith('box too large') ? '' : `\nthe site now:\n${view}`), 'move the origin, follow the ground (put parts on different layers), or mark cells to clear with "."');
  }
  // 1) clear: top-down so nothing falls into the cleared space
  let dug = 0, digFail = 0, digErr = '';
  const needsClearing = (p: Vec3) => !['air', 'cave_air', 'void_air'].includes(bot.blockAt(p)?.name ?? '');
  const toDig = [...air.filter(needsClearing), ...ownReplace.map(c => c.p)];
  ({ dug, failed: digFail, lastErr: digErr } = await digCells(ctx, toDig));
  // 2) place: full blocks bottom-up first, then attachments (torches, redstone, doors...) bottom-up
  const isAttachment = (s: BlockSpec) => !(bot.registry.blocksByName[s.name] as any)?.boundingBox || (bot.registry.blocksByName[s.name] as any).boundingBox !== 'block' || /_door$|torch|lever|button|repeater|comparator|redstone_wire|rail|ladder|_pressure_plate|_carpet|_sign|_bed$/.test(s.name);
  let todo = place.filter(c => !matches(bot, c.spec, c.p) && !(/_door$/.test(c.spec.name) && (c.spec.props.half === 'upper' || byPos.get(c.p.offset(0, -1, 0).toString())?.spec.name === c.spec.name)));
  todo.sort((a, b) => Number(isAttachment(a.spec)) - Number(isAttachment(b.spec)) || a.p.y - b.p.y);
  const total = todo.length;
  let placed = 0, occupied = 0, failed = 0;
  const errors: string[] = [];
  const tries = new Map<object, number>();
  let last = Date.now(), given = 0;   // when a cell was last placed; cells given up when nothing had gone in for long
  let hard: Vec3[] = [];   // cells that could not be got at: what lies round them comes last
  const later = (c: { p: Vec3 }) => hard.some(h => h.distanceTo(c.p) < 4);
  for (let pass = 0; pass < 5 && todo.length; pass++) {
    const next: typeof todo = [];
    // within a pass: lowest first, then nearest to the bot (re-sorted as it moves)
    while (todo.length) {
      ctx.check();
      const me = bot.entity.position;
      let bi = 0;
      for (let i = 1; i < todo.length; i++) {
        const a = todo[i], b = todo[bi];
        const ka = Number(later(a)) * 1e4 + Number(isAttachment(a.spec)) * 1000 + a.p.y, kb = Number(later(b)) * 1e4 + Number(isAttachment(b.spec)) * 1000 + b.p.y;
        if (ka < kb || (ka === kb && a.p.distanceTo(me) < b.p.distanceTo(me))) bi = i;
      }
      const c = todo.splice(bi, 1)[0];
      ctx.progress(`building: ${placed}/${total} placed`);
      try {
        const plain = !['facing', 'axis', 'half', 'type', 'face'].some(k => c.spec.props[k] !== undefined) && itemForBlock(bot, c.spec.name) === c.spec.name;
        const r = plain ? await placeAt(ctx, c.spec.name, c.p) : await placeSpec(ctx, c.spec, c.p);
        if (r === 'placed') { placed++; last = Date.now(); hard = hard.filter(h => h.distanceTo(c.p) >= 4); }
        else if (r === 'no_support') next.push(c);
      } catch (err: any) {
        if (ctx.signal.aborted) throw err;
        if (/occupied/.test(err.message)) occupied++;
        else if (/refused|did not answer|could not place/.test(err.message) && (tries.get(c) ?? 0) < 2) { tries.set(c, (tries.get(c) ?? 0) + 1); next.push(c); }   // transient: retry next pass from another spot
        else { failed++; if (errors.length < 3) errors.push(err.message); if (/^(NO_PATH|STUCK)$/.test(err.code)) hard.push(c.p); }
        if (/no .* left/.test(err.message)) { todo = []; break; }
      }
      // (each cell out of reach costs seconds of climbing about: the client sees the site and knows a better way up)
      if (Date.now() - last > 45_000 && todo.every(later)) { given = todo.length + next.length; todo = []; next.length = 0; }
    }
    todo = next;
  }
  const wrong = place.filter(c => !matches(bot, c.spec, c.p));
  const blocked = air.filter(needsClearing);
  const brokenDoors = place.filter(lowerDoor).filter(c => {
    const up = bot.blockAt(c.p.offset(0, 1, 0));
    return up?.name !== c.spec.name || up.getProperties().half !== 'upper';
  });
  const parts = [`blueprint ${fmtPos(box.from)}..${fmtPos(box.to)}: placed ${placed}/${total}`];
  if (dug) parts.push(`dug ${dug}` + (ownReplace.length ? ` (${ownReplace.length} of them ground, plants or your own blocks where the design goes)` : ''));
  if (digFail) parts.push(`${digFail} could not be dug (last: ${digErr.slice(0, 160)})`);
  if (occupied) parts.push(`${occupied} cells occupied by other blocks (left as is; use "." in the blueprint to clear them)`);
  if (todo.length) parts.push(`${todo.length} had nothing to attach to (${todo.slice(0, 3).map(c => `${specText(c.spec)} ${fmtPos(c.p)}`).join(', ')})`);
  if (given) parts.push(`stopped: nothing could be placed for 45s from around ${fmtPos(bot.entity.position)}, ${given} cells are left`);
  if (failed) parts.push(`${failed} failed: ${errors.join(' | ')}`);
  if (blocked.length) parts.push(`${blocked.length} cells should be air, e.g. ${fmtPos(blocked[0])}`);
  if (brokenDoors.length) parts.push(`missing upper door half above ${fmtPos(brokenDoors[0].p)}`);
  if (wrong.length) parts.push(`${wrong.length} cells differ from the blueprint (e.g. ${wrong.slice(0, 3).map(c => `${fmtPos(c.p)} is ${bot.blockAt(c.p)?.name}, wanted ${specText(c.spec)}`).join('; ')})`);
  else if (!blocked.length && !brokenDoors.length) parts.push('all cells match the blueprint');
  for (const c of place) if (/_fence_gate$/.test(c.spec.name) || /_door$/.test(c.spec.name) && /_door$/.test(bot.blockAt(c.p)?.name ?? '') && (bot.blockAt(c.p)!.getProperties() as any).half === 'lower') { const g = doorGap(bot, c.p); if (g && !parts.some(x => x.includes(g.slice(2)))) parts.push(g.slice(2)); }
  const ragged = (args as any).layers?.map((l: string[], i: number) => ({ i, lens: l.map(r => r.length) })).filter((x: any) => new Set(x.lens).size > 1) ?? [];
  if (ragged.length) parts.push(`note: rows of layer ${ragged.map((x: any) => `${x.i} have lengths ${x.lens.join(',')}`).join('; layer ')}: a row ends where its text ends, so cells after a short row were not built (write every row at full width, ' ' for cells to leave as they are)`);
  // Existing unrelated structures are deliberately preserved. A missing requested
  // block elsewhere, a door mismatch, or an obstructed interior needs a repair.
  if ((placed === 0 && total > 0) || blocked.length || brokenDoors.length || wrong.some(c => isDoor(c.spec.name) || !conflicts.includes(c))) throw new ActionError(parts.join('; '), 'use look to inspect the site, then fix the blueprint');
  return parts.join('; ');
}
