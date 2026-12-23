import type { Bot } from 'mineflayer';
import { blowOf, dirTo, type Death } from '../body/body.ts';
import { clouds, fmtPos, inventoryCounts, isHostile, scanBlocks, timePhase, UTILITY, websRound, freeSlots, DANGER } from './world.ts';
import { enclosureHint, roomCheck } from './room.ts';
import { recoveryNote } from './food.ts';
import { tallThings } from './view.ts';
import { worldChanges, describeChanges } from '../body/body.ts';

// seen from any distance: the player's screen shows where they are too
const BOSS = /^(ender_dragon|wither)$/;

// tall builds change rarely and cost a column scan: refresh every 30 s or after moving 8 blocks
let tallCache: { at: number; pos: any; text: string } | null = null;

// Rounding must not make a living player look dead: 0.4 is shown as <1.
export const hpText = (h: number): string => h > 0 && h < 1 ? '<1' : String(Math.round(h));

export function droppedItems(bot: Bot): string {
  const groups = new Map<string, { count: number; dist: number; pos: string }>();
  for (const e of Object.values(bot.entities)) {
    if (e.name !== 'item' || !e.position || e.isValid === false) continue;
    const dist = e.position.distanceTo(bot.entity.position);
    if (dist > 64) continue;
    const item = e.getDroppedItem?.();
    const name = item?.name ?? 'unknown stack';
    const group = groups.get(name);
    const count = (group?.count ?? 0) + (item?.count ?? 1);
    if (!group || dist < group.dist) groups.set(name, { count, dist, pos: fmtPos(e.position.floored()) });
    else group.count = count;
  }
  return [...groups].sort((a, b) => a[1].dist - b[1].dist).slice(0, 8)
    .map(([name, g]) => `${name}×${g.count} nearest ${Math.ceil(g.dist)}m ${g.pos}`).join('; ');
}

// What lies close by, with every cell it lies in: told with every result, so that nothing fought or dug for is forgotten.
function lyingNear(bot: Bot): string {
  const kinds = new Map<string, { n: number; at: Set<string> }>();
  for (const e of Object.values(bot.entities) as any[]) {
    if (e.name !== 'item' || e.isValid === false || e.thrownAway || !e.position || e.position.distanceTo(bot.entity.position) > 10) continue;
    const item = e.getDroppedItem?.(), k = kinds.get(item?.name ?? 'item') ?? { n: 0, at: new Set<string>() };
    k.n += item?.count ?? 1; k.at.add(fmtPos(e.position.floored())); kinds.set(item?.name ?? 'item', k);
  }
  return [...kinds].slice(0, 8).map(([name, k]) => `${name}×${k.n} at ${[...k.at].slice(0, 3).join(' ')}${k.at.size > 3 ? ` and ${k.at.size - 3} more places` : ''}`).join('; ');
}

// Server tracking includes entities behind walls. Check only the nearest
// member we actually report, and distinguish a blocked ray from no route.
export function entityDirection(bot: Bot, target: Bot['entity']): string {
  const me = bot.entity.position;
  const dy = Math.round(target.position.y - me.y);
  const vertical = Math.abs(dy) >= 2 ? ` ${Math.abs(dy)}m ${dy > 0 ? 'above' : 'below'}` : '';
  const eye = me.offset(0, 1.62, 0);
  const delta = target.position.offset(0, (target.height ?? 1) / 2, 0).minus(eye);
  const distance = delta.norm();
  const blocked = distance > 0 && bot.world.raycast(eye, delta.normalize(), distance);
  const direction = dirTo(bot, target.position);
  const location = vertical && (direction === 'below' || direction === 'here') ? vertical.trim() : direction + vertical;
  return `${location}${blocked ? ' (line of sight blocked)' : ''}`;
}

// Where a step or a dig ends in a fall that hurts: beside the feet, and under a thin floor.
export function falls(bot: Bot): string[] {
  const f = bot.entity.position.offset(0, 0.01, 0).floored(), at = (x: number, y: number, z: number) => bot.blockAt(f.offset(x, y, z));
  const open = (b: any) => !!b && b.boundingBox === 'empty' && !/water|ladder|vine|lava/.test(b.name);
  const fall = (x: number, y: number, z: number) => { let n = 0; while (n < 60 && open(at(x, y - n, z))) n++; const end = at(x, y - n, z)?.name; return end === 'water' ? { n: 0, end } : { n, end }; };
  const say = (d: { n: number; end?: string }) => `${d.n >= 60 ? '60+' : d.n}m drop${d.end === 'lava' ? ' into lava' : ''}`, out: string[] = [];
  let worst: { n: number; end?: string; far: number; dir: string } | undefined;
  for (const [x, z, dir] of [[1, 0, 'E'], [-1, 0, 'W'], [0, 1, 'S'], [0, -1, 'N']] as [number, number, string][])
    for (const far of [1, 2]) {
      if (![0, 1].every(y => open(at(x * far, y, z * far)))) break;
      const d = fall(x * far, -1, z * far);
      if (d.n >= 5) { if (!worst || far < worst.far || (far === worst.far && d.n > worst.n)) worst = { ...d, far, dir }; break; }
    }
  if (worst) out.push(`${say(worst)} ${worst.far}m ${worst.dir}`);
  const under = at(0, -1, 0)?.boundingBox === 'block' ? fall(0, -2, 0) : null;
  if (under && under.n >= 5) out.push(`your floor is one block thick over a ${say(under)}`);
  return out;
}

// Compact text observation: what the client is told of the player and the world around it.
export function observe(bot: Bot, opts: { events: string[]; startedAt: number; running?: string }): string {
  if (!bot.entity) return '<observation>not connected to the server</observation>';
  const me = bot.entity.position;
  const lines: string[] = [];
  const t = Math.round((Date.now() - opts.startedAt) / 1000);
  lines.push(`<observation t=${t}s>`);

  const held = bot.heldItem?.name ?? 'nothing';
  const armor = [5, 6, 7, 8].map(s => bot.inventory.slots[s]?.name).filter(Boolean).join(', ') || '-';
  const dim = String(bot.game?.dimension ?? 'overworld').replace('minecraft:', '');
  const biome = safeBiome(bot);
  const web = websRound(bot)[0];
  const flags = [web ? `CAUGHT IN A COBWEB at ${fmtPos(web)}: dig it (a sword cuts it in a moment, by hand 20 s)` : '', (bot.entity as any).isInWater ? 'in water' : '', (bot.entity as any).isInLava ? 'IN LAVA' : '', Number((bot.entity as any).metadata?.[0]) & 1 ? 'ON FIRE' : '',
    bot.oxygenLevel < 20 ? `air ${bot.oxygenLevel}/20` : ''].filter(Boolean).join(', ');
  lines.push(`self: ${fmtPos(me)} ${dim}${biome ? ' ' + biome : ''} | hp ${hpText(bot.health)}/20 food ${bot.food}/20 | holding ${held}${bot.inventory.slots[45] ? `, off-hand ${bot.inventory.slots[45].name}` : ''} | armor ${armor}${flags ? ' | ' + flags : ''}`);
  const recovery = recoveryNote(bot);
  if (recovery) lines.push(recovery);
  const enclosure = enclosureHint(bot);
  if (enclosure) lines.push(enclosure);
  else if (dim === 'overworld' && bot.blockAt(me.offset(0, 1, 0))?.skyLight === 0) {
    lines.push('no skylight here. For outdoor goals use go_to(surface=true) before exploring horizontally.');
    if (!bot.inventory.items().some(i => i.name.endsWith('_pickaxe')))
      lines.push('no pickaxe for tunneling. Check materials for a replacement before a long trip through rock.');
  }
  if (dim === 'overworld') lines.push(`time: ${timePhase(bot)}${bot.isRaining ? ' | raining' : ''}`);
  const bars = ((bot as any).bossBars ?? []).filter((b: any) => Number(b.health) > 0).map((b: any) => `${(Number(b.health) * 100).toFixed(0)}%`);
  if (bars.length) lines.push(`boss health: ${bars.join(', ')}`);
  // a door close by: the state of the room behind it, so a house is not reported finished with a gap in it
  const door = bot.findBlock({ matching: (b: any) => /_door$/.test(b.name), maxDistance: 8 });
  const roomState = door && roomCheck(bot, door.position);
  if (roomState) lines.push(`nearest door: ${roomState}`);
  // where the drops of recent deaths lie, and how long they last yet (their clock stands still while nobody is near)
  for (const d of ((bot as any).deaths ?? []) as Death[]) {
    const here = d.dim === bot.game.dimension, dist = Math.round(d.pos.distanceTo(me));
    lines.push(`you died at ${fmtPos(d.pos)}${d.by ? ` (${d.by}${(d.nth ?? 1) > 1 ? `, death number ${d.nth} there: go about it another way or let it go` : ''})` : ''}${here ? `, ${dist} m from here` : ` in ${d.dim}`}: your drops last ${300 - d.aged} s more ${here && dist <= 160 ? '(running covers about 5 m/s)' : 'of time spent near them; the clock stands still while you are away, so prepare fully first'}`);
  }

  const inv = [...inventoryCounts(bot)].map(([k, v]) => `${k} ${v}`).join(', ') || 'empty';
  lines.push(`inventory (${36 - freeSlots(bot)}/36 slots${freeSlots(bot) ? '' : ', FULL: what does not stack with these stays on the ground'}): ${inv}`);
  const worn = [...bot.inventory.items(), ...[5, 6, 7, 8, 45].map(i => bot.inventory.slots[i])].filter((i: any) => i?.maxDurability && i.maxDurability - (i.durabilityUsed ?? 0) <= Math.max(20, i.maxDurability * 0.12));
  if (worn.length) lines.push(`nearly worn out: ${worn.map((i: any) => `${i.name} (${i.maxDurability - (i.durabilityUsed ?? 0)} uses left)`).join(', ')}`);

  const groups = scanBlocks(bot, 48);
  const res = groups.filter(g => !UTILITY.has(g.name) && g.name !== 'bed' && g.name !== 'lava').slice(0, 10)
    .map(g => `${g.name}×${g.count} ${Math.round(g.dist)}m ${dirTo(bot, g.nearest)} ${fmtPos(g.nearest)}`);
  lines.push(`resources (≤48m): ${res.join('; ') || 'nothing notable (explore to find more)'}`);
  const util = groups.filter(g => UTILITY.has(g.name) || g.name === 'bed').slice(0, 6)
    .map(g => `${g.name} ${Math.round(g.dist)}m ${fmtPos(g.nearest)}`);
  if (util.length) lines.push(`structures: ${util.join('; ')}`);
  if (!tallCache || Date.now() - tallCache.at > 30_000 || tallCache.pos.distanceTo(me) > 8)
    tallCache = { at: Date.now(), pos: me.clone(), text: tallThings(bot, me.floored(), 12).split('\n').slice(1).join('; ') };
  if (tallCache.text) lines.push(`tall builds (≤12m, 8+ above you; look mode=side to see one): ${tallCache.text}`);

  const ents: string[] = [];
  const animals = new Map<string, { n: number; d: number; entity: Bot['entity'] }>();
  // nearest first: the list is cut at 12, and what is cut must be the far ones
  const around = Object.values(bot.entities).filter(e => e !== bot.entity && e.position && (e.position.distanceTo(me) <= 32 || BOSS.test(e.name ?? '')))
    .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me));
  let unlisted = 0;
  const hidden = new Map<string, { n: number; entity: Bot['entity'] }>();   // hostile, behind blocks and not close: by kind
  for (const e of around) {
    const d = e.position.distanceTo(me);
    if (d > 5 && isHostile(e) && entityDirection(bot, e).includes('blocked')) {
      const h = hidden.get(e.name!);
      if (h) h.n++; else hidden.set(e.name!, { n: 1, entity: e });
      continue;
    }
    if (ents.length >= 12) { if (e.type === 'player' || isHostile(e)) unlisted++; continue; }
    if (e.type === 'player') ents.push(`${e.username} [player] ${Math.round(d)}m ${entityDirection(bot, e)}`);
    // a baby piglin takes gold and gives nothing back (entity metadata: piglin 17, the zombie kinds 16)
    else if (isHostile(e)) ents.push(`${e.name}${(e.metadata as any)?.[e.name === 'piglin' ? 17 : 16] === true && /^(piglin|zombie|husk|drowned|zombie_villager|zombified_piglin|hoglin|zoglin)$/.test(e.name ?? '') ? ' (baby)' : ''}${e.name === 'ender_dragon' ? [3, 5, 6, 7].includes((e.metadata as any)?.[16]) ? ' perched' : ' flying' : ''} [hostile${DANGER[e.name!] ? ': ' + DANGER[e.name!] : ''}${blowOf(bot, e.name) ? `; a blow of it cost you ${blowOf(bot, e.name)}` : ''}] ${Math.round(d)}m ${entityDirection(bot, e)}${d <= 16 || BOSS.test(e.name ?? '') ? ' ' + fmtPos(e.position.floored()) : ''}`);
    else if (e.name === 'item' || e.name === 'area_effect_cloud') continue;
    else if (e.name) {
      const a = animals.get(e.name);
      if (!a) animals.set(e.name, { n: 1, d, entity: e });
      else { a.n++; if (d < a.d) { a.d = d; a.entity = e; } }
    }
  }
  for (const c of clouds(bot).filter(c => c.edge < 24).slice(0, 3)) ents.unshift(`harmful cloud ${c.edge <= 0 ? 'YOU STAND IN IT' : `its edge ${c.edge.toFixed(0)}m ${entityDirection(bot, c.entity)}`} (middle ${fmtPos(c.entity.position.floored())}, radius ${c.radius.toFixed(1)})`);
  for (const [k, a] of animals) {
    if (ents.length >= 12) break;
    ents.push(`${k}${a.n > 1 ? '×' + a.n : ''} ${Math.round(a.d)}m ${entityDirection(bot, a.entity)}`);
  }
  if (hidden.size) ents.length = Math.min(ents.length, 12), ents.push(`behind blocks: ${[...hidden].map(([k, h]) => `${k}${h.n > 1 ? '×' + h.n : ''} ${h.n > 1 ? 'nearest ' : ''}${Math.round(h.entity.position.distanceTo(me))}m ${entityDirection(bot, h.entity).replace(' (line of sight blocked)', '')}`).join(', ')}`);
  lines.push(`entities (≤32m): ${ents.slice(0, 13).join('; ') || 'none'}${unlisted ? `; and ${unlisted} more hostile or players farther away` : ''}`);
  const near = lyingNear(bot);
  if (near) lines.push(`lying within 10m: ${near}${freeSlots(bot) ? '' : ' (your bag is full: only what stacks with something in it can be picked up; drop something first)'}`);
  const drops = droppedItems(bot);
  if (drops) lines.push(`tracked drops (≤64m, pickup within 16m): ${drops}`);

  // what changed lately: the bot's own work, and what others (players, explosions) did around it
  const since = Date.now() - 15 * 60_000;
  const recent = worldChanges(bot).filter(c => c.t >= since);
  const mine = recent.filter(c => c.by === 'me'), others = recent.filter(c => c.by === 'other');
  if (mine.length) lines.push(`your changes to the world (last 15 min): ${describeChanges(mine, 4)}`);
  if (others.length) lines.push(`changed near you by others (last 15 min): ${describeChanges(others, 4)}`);

  const lava = groups.find(g => g.name === 'lava' && g.dist < 12);
  const hazards = [lava && `lava ${Math.round(lava.dist)}m ${dirTo(bot, lava.nearest)} ${fmtPos(lava.nearest)}`, ...falls(bot)].filter(Boolean);
  if (hazards.length) lines.push(`hazards: ${hazards.join('; ')}`);

  if (opts.running) lines.push(`running: ${opts.running}`);
  if (opts.events.length) lines.push(`events since your last turn:\n- ${opts.events.join('\n- ')}`);
  lines.push('</observation>');
  return lines.join('\n');
}

function safeBiome(bot: Bot): string {
  try {
    const b = bot.blockAt(bot.entity.position);
    const id = (b as any)?.biome?.id;
    return id != null ? (bot.registry.biomes[id]?.name ?? '') : '';
  } catch { return ''; }
}
