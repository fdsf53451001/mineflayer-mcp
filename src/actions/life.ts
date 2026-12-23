import { Vec3 } from 'vec3';
import type { Bot } from 'mineflayer';
import { ApproachProgress } from './progress.ts';
import { ActionError, type ActionContext } from './runtime.ts';
import { goals, gotoGoal, moveAway, walkOnly, onOwnGround, SHOOTER } from './movement.ts';
import { countItem, fmtPos, isEnemy, isHostile, resolveItemName, inventoryCounts, SPARE, emptyHand, standsAt } from '../perception/world.ts';
import { sleep, waitFor } from '../util/log.ts';
import { blowOf, isBuilt } from '../body/body.ts';
import { enclosureHint, openings } from '../perception/room.ts';
import { entityDirection } from '../perception/observe.ts';
import { bestFood, foodInfo } from '../perception/food.ts';

export async function eat(ctx: ActionContext, args: { item?: string }): Promise<string> {
  const { bot } = ctx;
  const name = args.item && resolveItemName(bot, args.item);
  if (args.item && (!name || !foodInfo(bot, name))) throw new ActionError(`${args.item} is not edible`);
  const item = name ? bot.inventory.items().find(i => i.name === name) : bestFood(bot);
  if (name && !item) throw new ActionError(`no ${name} in inventory`);
  if (!item) {
    const risky = bot.inventory.items().filter(i => foodInfo(bot, i.name)).map(i => i.name);
    if (risky.length) throw new ActionError(`only food with possible side effects available: ${[...new Set(risky)].join(', ')}`,
      'cook raw chicken or choose another source. Specify an item explicitly to accept its side effects.');
    throw new ActionError('no food in inventory', 'check nearby crops, fruit or animals and available recipes; read skill survival');
  }
  if (bot.food >= 20 && !item.name.includes('golden_apple')) throw new ActionError('not hungry (food 20/20); eating is not possible now');
  const before = bot.food;
  const count = countItem(bot, item.name);
  await bot.equip(item, 'hand');
  ctx.check();
  const onAbort = () => { try { (bot as any).deactivateItem(); } catch { /* ignore */ } };
  ctx.signal.addEventListener('abort', onAbort, { once: true });
  try { await bot.consume(); } finally { ctx.signal.removeEventListener('abort', onAbort); }
  // Mineflayer may also resolve consume on a held-item or cooldown update, before the 1.6 s use finishes.
  const changed = await waitFor(() => ctx.signal.aborted || bot.food > before || countItem(bot, item.name) < count, 2500);
  ctx.check();
  if (!changed && bot.game.gameMode !== 'creative')
    throw new ActionError(`could not confirm eating ${item.name}`, 'check hunger and inventory before retrying');
  return `ate ${item.name}: food ${before}→${bot.food}`;
}

const ARMOR_SLOTS: [string, 'head' | 'torso' | 'legs' | 'feet'][] = [['helmet', 'head'], ['chestplate', 'torso'], ['leggings', 'legs'], ['boots', 'feet']];
const TIER = ['netherite', 'diamond', 'iron', 'chainmail', 'copper', 'golden', 'stone', 'leather', 'wooden', 'turtle'];

// Back into the bag with what is worn or held in the off-hand.
const WORN: Record<number, any> = { 5: 'head', 6: 'torso', 7: 'legs', 8: 'feet', 45: 'off-hand' };
async function takeOff(bot: Bot, name: string): Promise<void> {
  for (const n of Object.keys(WORN).map(Number)) if (bot.inventory.slots[n]?.name === name) {
    // (with no slot free for it the game drops it on the ground)
    if (!bot.inventory.emptySlotCount()) throw new ActionError(`no free slot in the bag to take the ${name} off into`, 'drop or store something first');
    await bot.unequip(WORN[n]);
  }
}

export async function equip(ctx: ActionContext, args: { item: string; slot?: string }): Promise<string> {
  const { bot } = ctx;
  if (args.item === 'armor' || args.item === 'best_armor') {
    const done: string[] = [];
    for (const [suffix, slot] of ARMOR_SLOTS) {
      const c = bot.inventory.items().filter(i => i.name.endsWith('_' + suffix)).sort((a, b) => TIER.findIndex(t => a.name.startsWith(t)) - TIER.findIndex(t => b.name.startsWith(t)));
      // a piece already worn stays unless the inventory holds a better one (else iron picked up later replaces diamond)
      const tier = (n?: string) => { const t = n ? TIER.findIndex(x => n.startsWith(x)) : -1; return t < 0 ? TIER.length : t; };
      const worn = bot.inventory.slots[bot.getEquipmentDestSlot(slot)];
      // (in the Nether a piece of gold is worn against the piglins: it stays unless another one is worn)
      const gold = worn?.name.startsWith('golden_') && /nether/.test(bot.game.dimension) && ![5, 6, 7, 8].some(n => bot.inventory.slots[n] !== worn && bot.inventory.slots[n]?.name.startsWith('golden_'));
      if (c[0] && !gold && tier(c[0].name) < tier(worn?.name)) { await bot.equip(c[0], slot); done.push(c[0].name); }
      else if (worn) done.push(worn.name);
    }
    if (!done.length) throw new ActionError('no armor in inventory');
    return `wearing ${done.join(', ')}`;
  }
  const name = resolveItemName(bot, args.item);
  const it = bot.inventory.items().find(i => i.name === name);
  const worn = [5, 6, 7, 8, 45].find(n => name && bot.inventory.slots[n]?.name === name);
  if (!it && worn != null) {
    if (args.slot !== 'hand') return `${name} is already ${worn === 45 ? 'in the off-hand' : 'worn'}`;
    await takeOff(bot, name!);
    return equip(ctx, args);
  }
  if (!it) throw new ActionError(`no ${args.item} in inventory`);
  let dest: any = args.slot ?? 'hand';
  if (!args.slot) for (const [suffix, slot] of ARMOR_SLOTS) if (it.name.endsWith('_' + suffix)) dest = slot;
  if (it.name === 'shield' && !args.slot) dest = 'off-hand';
  await bot.equip(it, dest);
  return `equipped ${it.name} (${dest})`;
}

export function bestWeapon(bot: Bot) {
  const score = (n: string) => (n.endsWith('_sword') ? 10 : n.endsWith('_axe') ? 8 : 0) + (6 - Math.max(0, TIER.findIndex(t => n.startsWith(t))));
  return bot.inventory.items().filter(i => i.name.endsWith('_sword') || i.name.endsWith('_axe')).sort((a, b) => score(b.name) - score(a.name))[0];
}

// Only a sword sweeps: what to strike with where a sweep would hit a neighbour. (null: the bare hand)
export const bluntWeapon = (bot: Bot) => ['_axe', '_pickaxe', '_shovel'].map(k => bot.inventory.items().find(i => i.name.endsWith(k))).find(Boolean) ?? null;
async function take(bot: Bot, w: any): Promise<boolean> {
  if (w ? bot.heldItem?.type === w.type : !bot.heldItem) return false;
  const before = bot.heldItem?.type;
  await (w ? bot.equip(w, 'hand') : emptyHand(bot)).catch(() => {});
  return bot.heldItem?.type !== before;   // (with a full bag no hand gets empty)
}

// how long the held weapon takes to strike with full strength again
function cooldown(bot: Bot) {
  const n = bot.heldItem?.name ?? '';
  return /^(wooden|stone)_axe$/.test(n) ? 1280 : /^iron_axe$/.test(n) ? 1140 : n.endsWith('_axe') ? 1030 : n.endsWith('_pickaxe') ? 850 : n.endsWith('_shovel') ? 1000 : 650;
}

// The shield as a player uses it: up between two blows, down for the blow itself.
async function shieldArm(bot: Bot) {
  const s = bot.inventory.items().find(i => i.name === 'shield');
  if (s && !bot.inventory.slots[45]) await bot.equip(s, 'off-hand').catch(() => {});
  let up = false;
  return {
    raise() { if (!up && bot.inventory.slots[45]?.name === 'shield') { bot.activateItem(true); up = true; } },
    lower() { if (up) { bot.deactivateItem(); up = false; } },
  };
}

// A full blow with a sword, struck with both feet on the ground, sweeps: it also strikes what stands within a metre of
// the one struck. Those that keep the peace until they are struck all turn on the player then, a whole group of them.
const STRIKES_BACK = /^(zombified_piglin|enderman|wolf|bee|polar_bear|llama|iron_golem|goat|panda|dolphin)$/;
export function sweepsNeutral(bot: any, target: any): boolean {
  if (!/_sword$/.test(bestWeapon(bot)?.name ?? '')) return false;
  const near = (e: any, m: number) => Math.abs(e.position.x - target.position.x) < m && Math.abs(e.position.z - target.position.z) < m && Math.abs(e.position.y - target.position.y) < 2.5;
  return Object.values(bot.entities).some((e: any) => e !== target && e !== bot.entity && e.isValid !== false && STRIKES_BACK.test(e.name ?? '') && !isHostile(e)
    && near(e, 2.2) && e.position.distanceTo(bot.entity.position) < 4);
}

// Mobs that must come close to hurt: a zombie's or wither skeleton's arm is half as long as a player's.
export const MELEE = /^(zombie|husk|drowned|zombie_villager|wither_skeleton|piglin|zombified_piglin|spider|cave_spider|silverfish|endermite|vindicator|creeper|enderman|blaze|hoglin|zoglin|piglin_brute|slime|magma_cube)$/;

type Look = (p: Vec3) => { name: string; boundingBox: string } | null;
// Ground that carries under all of the feet at x,z, with nothing in it that burns; down: also as many blocks lower.
// (soul sand, a path and farmland are a little lower than a full block)
const carriesAt = (at: Look, y: number, down = 0) => (x: number, z: number) => [[0.3, 0.3], [0.3, -0.3], [-0.3, 0.3], [-0.3, -0.3]].every(([ox, oz]) => Array.from({ length: down + 1 }, (_, k) => k).some(k => {
  const c = new Vec3(Math.floor(x + ox), Math.floor(y + 0.2) - k, Math.floor(z + oz));
  const feet = at(c), head = at(c.offset(0, 1, 0)), floor = at(c.offset(0, -1, 0));
  return feet?.boundingBox === 'empty' && head?.boundingBox === 'empty' && !/lava|fire|water/.test(feet.name) && floor?.boundingBox === 'block' && !/magma|cactus|campfire/.test(floor.name);
}));
// Where to step so that nothing with short arms gets near: of the eight ways, the one that leads farthest from all of
// them over ground that carries. null: nowhere better than here.
export function stepBack(at: Look, me: Vec3, foes: Vec3[]): Vec3 | null {
  const carries = carriesAt(at, me.y);
  const room = (x: number, z: number) => Math.min(...foes.map(f => Math.hypot(f.x - x, f.z - z)));
  let best: Vec3 | null = null, most = room(me.x, me.z) + 0.3;
  for (let i = 0; i < 8; i++) {
    const a = i * Math.PI / 4, dx = Math.cos(a), dz = Math.sin(a);
    if (![0.5, 1, 1.5].every(k => carries(me.x + dx * k, me.z + dz * k))) continue;
    const r = room(me.x + dx * 1.5, me.z + dz * 1.5);
    if (r > most) { most = r; best = new Vec3(dx, 0, dz); }
  }
  return best;
}

// A walker does 0.1 (4.3 m/s); mobs are measured on another scale, on which 0.35 is about as quick.
const quicker = (e: any) => (e.attributes?.['minecraft:movement_speed'] ?? e.attributes?.movement_speed) && speedOf(e) > 0.35;
function speedOf(e: any): number {
  const a = e.attributes['minecraft:movement_speed'] ?? e.attributes.movement_speed;
  let v = a.value; for (const m of a.modifiers ?? []) if (m.operation === 0) v += m.amount;
  const base = v; for (const m of a.modifiers ?? []) if (m.operation === 1) v += base * m.amount;
  for (const m of a.modifiers ?? []) if (m.operation === 2) v *= 1 + m.amount;
  return v;
}

// walk in a direction of the world while looking somewhere else
export function steer(bot: Bot, dir: Vec3 | null) {
  const yaw = bot.entity.yaw, f = dir ? -Math.sin(yaw) * dir.x - Math.cos(yaw) * dir.z : 0, r = dir ? Math.cos(yaw) * dir.x - Math.sin(yaw) * dir.z : 0;
  bot.setControlState('sprint', false);
  bot.setControlState('forward', f > 0.38); bot.setControlState('back', f < -0.38);
  bot.setControlState('right', r > 0.38); bot.setControlState('left', r < -0.38);
}

// Worn at once, as a player would: armour in the bag for a slot that is empty, or better than what the slot holds.
// (gold is left on: it is worn for the piglins, not for its strength)
export function armorToWear(bot: Bot): boolean {
  const tier = (n?: string) => { const t = n ? TIER.findIndex(x => n.startsWith(x)) : -1; return t < 0 ? TIER.length : t; };
  return ARMOR_SLOTS.some(([suffix, slot]) => {
    const worn = bot.inventory.slots[bot.getEquipmentDestSlot(slot)]?.name;
    return !worn?.startsWith('golden_') && bot.inventory.items().some(i => i.name.endsWith('_' + suffix) && tier(i.name) < tier(worn));
  });
}

// What is in the air on its way to the player and would arrive: arrows, a blaze's shots, a ghast's ball. Nearest first.
// The client is told where a shot started and which way, hardly ever where it is: that follows from the time since.
export function shotsAt(bot: Bot, within = 40): Bot['entity'][] {
  const me = bot.entity.position.offset(0, 1, 0), now = Date.now();
  return Object.values(bot.entities).filter((e: any) => {
    if (!/^(small_fireball|fireball|arrow|spectral_arrow)$/.test(e.name ?? '') || e.isValid === false || !e.velocity || e.own) return false;   // (one's own arrow bounces back off a dragon)
    const shot = e.shot ??= { at: now, from: e.position.clone() };
    const to = me.minus(shot.from), d = to.norm(), speed = e.velocity.norm();
    if (d > within || speed === 0) return false;
    // (the way it goes counts, not the number: velocities come 8000 times too small from this version of the protocol)
    const along = to.dot(e.velocity) / speed;
    if (along <= 0 || Math.sqrt(Math.max(0, d * d - along * along)) > (/arrow/.test(e.name) ? 2 + d * 0.1 : 2)) return false;
    // an arrow does 1.6 blocks a tick, a ball of fire starts slowly and gathers speed
    const ticks = /arrow/.test(e.name) ? d / 1.3 + 4 : Math.sqrt(d * 22) + 8;
    return now - shot.at < ticks * 50 && !entityDirection(bot, e).includes('blocked');
  }).sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me));
}

// Behind the shield until the danger is over: facing the creeper that is swelling, or the shot on its way, it takes all of it.
export async function block(ctx: ActionContext): Promise<string> {
  const { bot } = ctx;
  const shield = await shieldArm(bot);
  if (bot.inventory.slots[45]?.name !== 'shield') throw new ActionError('no shield');
  bot.clearControlStates();
  const hp = bot.health, until = Date.now() + 5000;
  const swelling = () => Object.values(bot.entities).filter(e => e.name === 'creeper' && e.isValid !== false && (e.metadata as any)?.[16] === 1 && e.position.distanceTo(bot.entity.position) < 8)
    .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0];
  let last = Date.now(), quiet = 250;
  try {
    while (Date.now() < until) {
      const c = swelling() ?? shotsAt(bot)[0];
      // (a blaze fires three, a third of a second apart)
      if (c) { last = Date.now(); quiet = c.name === 'creeper' ? 250 : 500; } else if (Date.now() - last > quiet) break;
      if (c) await bot.lookAt(c.name === 'creeper' ? c.position.offset(0, 1.2, 0) : c.position, true);
      shield.raise();
      await sleep(25, ctx.signal);
    }
  } finally { shield.lower(); }
  return `held the shield up (hp ${Math.round(hp)}→${Math.round(bot.health)})`;
}

// The nearest cell to stand in out of the lava, and the way there through whatever a body passes (lava counts dear).
export function wayOutOfLava(at: (p: Vec3) => { name: string; boundingBox: string } | null, from: Vec3, reach = 8): Vec3[] | null {
  const pass = (p: Vec3) => { const b = at(p); return !!b && b.boundingBox === 'empty' && !/fire/.test(b.name); };
  const lava = (p: Vec3) => at(p)?.name === 'lava';
  const stand = (p: Vec3) => { const under = at(p.offset(0, -1, 0)); return !lava(p) && !lava(p.offset(0, 1, 0)) && !!under && under.boundingBox === 'block' && !/magma|cactus|campfire/.test(under.name); };
  const best = new Map<string, number>([[from.toString(), 0]]);
  const open: { p: Vec3; cost: number; way: Vec3[]; done?: boolean }[] = [{ p: from, cost: 0, way: [] }];
  while (open.length) {
    open.sort((a, b) => a.cost - b.cost);
    const c = open.shift()!;
    if (c.done) return c.way;
    if (c.cost > (best.get(c.p.toString()) ?? Infinity)) continue;
    // (a current carries the player on, back into the lava it may be: dry ground is worth a few steps more)
    if (stand(c.p) && c.way.length) open.push({ ...c, cost: c.cost + (at(c.p)?.name === 'water' ? 4 : 0), done: true });
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]]) {
      const n = c.p.offset(dx, dy, dz);
      if (Math.abs(n.x - from.x) > reach || Math.abs(n.z - from.z) > reach || Math.abs(n.y - from.y) > 4) continue;
      if (!pass(n) || !pass(n.offset(0, 1, 0))) continue;
      const cost = c.cost + (lava(n) ? 3 : 1);
      if (cost >= (best.get(n.toString()) ?? Infinity)) continue;
      best.set(n.toString(), cost);
      open.push({ p: n, cost, way: [...c.way, n] });
    }
  }
  return null;
}

// Out of the lava by the shortest way, steering directly: half a second of route planning is a heart.
export async function outOfLava(ctx: ActionContext): Promise<string> {
  const { bot } = ctx;
  const hp = bot.health, at = (p: Vec3) => bot.blockAt(p) as any;
  bot.pathfinder.setGoal(null); bot.clearControlStates();
  // proof against fire first, when it carries the potion: the lava can then be crossed at leisure
  const resists = () => Object.keys((bot.entity as any).effects ?? {}).some(id => Number(id) === (bot.registry as any).effectsByName?.FireResistance?.id);
  const drink = () => bot.inventory.items().find(i => i.name === 'potion' && /fire_resistance|"potionId":1[12]\b/.test(JSON.stringify((i as any).components ?? (i as any).nbt ?? '')));
  let drinking = 0, far: Vec3 | null = null, looked = 0;
  // no bank close by: the nearest one there is, in a straight line
  const farBank = (from: Vec3) => {
    let best: Vec3 | null = null, d = Infinity;
    for (let dx = -40; dx <= 40; dx++) for (let dz = -40; dz <= 40; dz++) {
      const h = Math.hypot(dx, dz);
      if (h >= d) continue;
      for (let y = from.y - 1; y <= from.y + 4; y++) {
        const p = new Vec3(from.x + dx, y, from.z + dz);
        if (at(p)?.boundingBox === 'empty' && at(p).name !== 'lava' && at(p.offset(0, 1, 0))?.boundingBox === 'empty' && at(p.offset(0, -1, 0))?.boundingBox === 'block') { best = p; d = h; break; }
      }
    }
    return best;
  };
  let dry = 0;
  try {
    while (dry < 4) {
      if ((bot.entity as any).isInLava && !resists() && Date.now() - drinking > 2500) {
        const potion = drink();
        if (potion) { drinking = Date.now(); void bot.equip(potion, 'hand').then(() => bot.activateItem()).catch(() => {}); }
      }
      const feet = bot.entity.position.offset(0, 0.1, 0).floored();
      const safe = !(bot.entity as any).isInLava && bot.entity.onGround && at(feet.offset(0, -1, 0))?.name !== 'lava' && !['lava', 'water'].includes(at(feet)?.name);
      dry = safe ? dry + 1 : 0;
      if (safe) bot.clearControlStates();
      else {
        const way = wayOutOfLava(at, feet);
        if (!way && Date.now() - looked > 3000) { looked = Date.now(); far = farBank(feet); }
        const to = way?.find(p => p.x !== feet.x || p.z !== feet.z) ?? way?.at(-1) ?? far;
        if (to) await bot.lookAt(new Vec3(to.x + 0.5, bot.entity.position.y + 1.62, to.z + 0.5), true);
        bot.setControlState('forward', !!to);
        bot.setControlState('jump', (bot.entity as any).isInLava || (!!to && to.y > feet.y));
      }
      await sleep(50, ctx.signal);
    }
  } finally { bot.clearControlStates(); }
  return `out of the lava at ${fmtPos(bot.entity.position)} (hp ${Math.round(hp)}→${Math.round(bot.health)})`;
}

// The mobs that can get at the player now: near, on its level, in plain sight. (an archer this close is struck, not fled)
export function closingIn(bot: Bot, within: number, level = 2.5): Bot['entity'][] {
  const me = bot.entity.position;
  return Object.values(bot.entities).filter((e: any) => e !== bot.entity && e.isValid !== false && isEnemy(bot, e) && (MELEE.test(e.name ?? '') || /^(skeleton|stray|bogged|pillager)$/.test(e.name ?? '')) &&
    e.name !== 'creeper' && e.position.distanceTo(me) <= within && Math.abs(e.position.y - me.y) < level &&
    !entityDirection(bot, e).includes('blocked')).sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me));
}

// One that is upon the player again at once wherever it runs: turning the back on it only gives the blows away.
export const inescapable = (e: { name?: string }) => e.name === 'enderman';

// The health at which a fight against these is broken off: what each of them can do twice more must not be the end.
// (as hard as it has struck through this armour; 2.5 for one that has not struck yet)
export function breakOff(bot: Bot, foes: Bot['entity'][]): number {
  if (foes.some(inescapable)) return 0;
  return Math.min(12, Math.max(4, 1 + 2 * foes.reduce((n, e) => n + blowCost(bot, e.name), 0)));
}
// (as it was felt through the armour worn now, before the first one as one reckons)
function blowCost(bot: Bot, name?: string): number {
  const hard = [5, 6, 7, 8].filter(i => /^(diamond|netherite)_/.test(bot.inventory.slots?.[i]?.name ?? '')).length === 4;
  const blow = blowOf(bot, name) || (/^(silverfish|endermite)$/.test(name ?? '') ? 1 : name === 'enderman' ? (hard ? 2 : 4) : 2.5);
  return name === 'wither_skeleton' ? blow + 4 : blow;   // (what it leaves behind goes on taking health for ten seconds)
}

// Three blocks up on a pillar nothing on foot can strike the player, while the player's arm reaches down to the heads of
// those that stand around it. (four with an enderman about: it is 2.9 high, and mobs hop at the foot of a wall)
// (spiders climb, creepers blow up, archers shoot: not with one of those about)
const ON_FOOT = /^(zombie|husk|drowned|zombie_villager|wither_skeleton|piglin|piglin_brute|zombified_piglin|vindicator|enderman|hoglin|zoglin|silverfish|endermite)$/;
// In a hole or a tunnel a few blocks shut out what shoots, sooner than any walk and without giving up the place.
export function shutInWith(bot: Bot): { cells: Vec3[]; item: string } | null {
  const cells = openings(bot), item = SPARE.find(n => countItem(bot, n) >= cells.length);
  return cells.length && cells.length <= 4 && item && !(bot.entity as any).isInWater ? { cells, item } : null;
}
// How many blocks up that is from this cell (feet): 0 = already so high, null = it cannot be done (no blocks, no room, wrong company).
export function pillarNeeded(bot: Bot, cell?: Vec3, floors = floorsRound(bot), clear = 3): number | null {
  const f = cell ?? standsAt(bot);
  const company = Object.values(bot.entities).filter((e: any) => e !== bot.entity && e.isValid !== false && isEnemy(bot, e) && !ON_FOOT.test(e.name ?? ''));
  if (company.some(e => e.position.distanceTo(bot.entity.position) < (SHOOTER.test(e.name ?? '') ? 24 : 10) && !entityDirection(bot, e).includes('blocked'))) return null;
  const round: number[] = [];
  for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) if (x || z) round.push(...floors(f.x + x, f.z + z).map(y => y - f.y));
  if (!bot.blockAt(f.offset(0, -1, 0))) return null;
  if (round.every(y => y <= -clear)) return 0;
  const blocks = (bot.entity as any).isInWater ? 0 : bot.inventory.items().filter(i => SPARE.includes(i.name)).reduce((n, i) => n + i.count, 0);
  // (a floor two above the feet is over the heads of those who would strike from it)
  const need = [1, 2, 3, 4, 5].find(up => round.every(y => y <= up - clear || y >= up + 2));
  if (!need || need > blocks) return null;
  for (let y = 0; y <= need + 1; y++) { const b = bot.blockAt(f.offset(0, y, 0)); if (!b || b.boundingBox !== 'empty' || /water|lava|fire/.test(b.name)) return null; }
  return need;
}
// the heights a mob could stand at in a column near the player's height
function floorsRound(bot: Bot): (x: number, z: number) => number[] {
  const known = new Map<string, number[]>(), y0 = Math.floor(bot.entity.position.y + 0.01);
  return (x, z) => {
    let out = known.get(`${x},${z}`);
    if (!out) {
      const solid = (y: number) => bot.blockAt(new Vec3(x, y, z))?.boundingBox === 'block';
      known.set(`${x},${z}`, out = []);
      for (let y = y0 - 7, below = solid(y - 1), at = solid(y), over = solid(y + 1); y <= y0 + 9; y++, below = at, at = over, over = solid(y + 1)) if (below && !at && !over) out.push(y);
    }
    return out;
  };
}
export const canGetUp = (bot: Bot, foes: Bot['entity'][]) => foes.every(e => ON_FOOT.test(e.name ?? '')) && pillarNeeded(bot) != null;
export async function getUp(ctx: ActionContext, need: number, items = SPARE, why = 'getting up out of their reach'): Promise<boolean> {
  const { bot } = ctx, pf = (bot as any).pathfinder, f = standsAt(bot);
  ctx.progress(why);
  const usual = walkOnly(bot), m = pf.movements;
  m.allow1by1towers = true;
  m.scafoldingBlocks = items.map(n => bot.registry.itemsByName[n]?.id).filter(x => x != null);
  try { await gotoGoal(ctx, new goals.GoalBlock(f.x, f.y + need, f.z), { label: 'up', stuckMs: 2500, thinkMs: 300 }); return true; }
  catch (e) { if (ctx.signal.aborted || !(e instanceof ActionError)) throw e; return false; }
  finally { usual(); }
}

// A place to stand from which this one can be looked in the eye.
class GoalInSight extends goals.Goal {
  private bot: Bot; private e: Bot['entity'];
  constructor(bot: Bot, e: Bot['entity']) { super(); this.bot = bot; this.e = e; }
  private to() { return this.e.position.offset(0, (this.e.height ?? 1.8) * 0.88, 0); }
  heuristic(n: Vec3) { return Math.max(0, this.to().distanceTo(new Vec3(n.x, n.y, n.z)) - 16); }
  isEnd(n: Vec3) {
    const from = new Vec3(n.x + 0.5, n.y + 1.62, n.z + 0.5), d = this.to().minus(from), far = d.norm();
    return far < 24 && far > 3 && !this.bot.world.raycast(from, d.scaled(1 / far), far);
  }
  hasChanged() { return false; }
}

// every cell the player stands in or beside is either solid at head height or roofed 2 above the floor
export function underLowRoof(bot: Bot): boolean {
  const f = standsAt(bot);
  const solid = (p: Vec3) => bot.blockAt(p)?.boundingBox === 'block';
  return [-1, 0, 1].every(x => [-1, 0, 1].every(z => solid(f.offset(x, 2, z)) || solid(f.offset(x, 1, z))));
}

export async function attack(ctx: ActionContext, args: { target: string; count?: number; seconds?: number; within?: number; stay?: boolean }): Promise<string> {
  // Despawns, chunk unloads and dimension changes also invalidate entities.
  const dead = new WeakSet<Bot['entity']>();
  const onDeath = (entity: Bot['entity']) => { if (entity) dead.add(entity); };
  ctx.bot.on('entityDead', onDeath);
  try { return await onOwnGround(ctx.bot, () => trackEncounter(ctx, args, dead)); }
  finally { ctx.bot.removeListener('entityDead', onDeath); }
}

// what lies about after a fight
async function fetchDrops(ctx: ActionContext): Promise<number> {
  const { bot } = ctx, me = bot.entity.position.clone();
  if (!Object.values(bot.entities).some(e => e.name === 'item' && !(e as any).thrownAway && e.position.distanceTo(me) <= 7)) return 0;
  const { pickupNear } = await import('./gather.ts');
  // (a block or two is dug for it only while nothing is about)
  return pickupNear(ctx, me, 7, 8000, undefined, new Set(), !enclosureHint(bot) && !closingIn(bot, 12, 6).length);
}

async function trackEncounter(ctx: ActionContext, args: { target: string; count?: number; seconds?: number; within?: number; stay?: boolean }, dead: WeakSet<Bot['entity']>): Promise<string> {
  const { bot } = ctx;
  const want = Math.min(args.count ?? 1, 20);
  const t = args.target.toLowerCase().trim();
  if (/^(animal|animals|mob|mobs)$/.test(t)) {
    const nearby = Object.values(bot.entities).filter(e => e !== bot.entity && e.isValid !== false &&
      e.type !== 'player' && e.name && e.name !== 'item' && e.position.distanceTo(bot.entity.position) <= 32);
    const names = [...new Set(nearby.map(e => e.name))].slice(0, 10);
    throw new ActionError(`"${t}" is a category, select a specific entity type`,
      names.length ? `nearby entity types: ${names.join(', ')}. Check distance and line of sight before choosing.`
        : 'no nearby mobs detected. Explore or choose a different resource.');
  }
  // within: only what comes that near, and done as soon as nothing of it is left there (the body defending itself)
  const matches = (e: any) => e !== bot.entity && e.isValid !== false &&
    (args.within ? closingIn(bot, args.within).includes(e) :
    t === 'hostile' ? isEnemy(bot, e) : e.name === t || e.username?.toLowerCase() === t);
  const defending = !!args.within;
  // A fight with hostile mobs has its ground: it goes on where the player chose to begin it. Running after one of them
  // ends among the others (0 damage taken standing here, dead 40 m further on).
  const began = bot.entity.position.clone(), GROUND = defending ? 7 : String(bot.game?.dimension).endsWith('the_nether') ? 14 : 28;
  const beyond = (e: any) => isHostile(e) && e.position.distanceTo(began) > GROUND;
  let kills = 0, hits = 0, blown = '';
  // (a thing breaks without dying)
  const gone = (e: any) => dead.has(e) || (e.isValid === false && /crystal|boat|minecart|item_frame|painting/.test(e.name ?? ''));
  const w = bestWeapon(bot);
  if (w) await bot.equip(w, 'hand');
  const shield = await shieldArm(bot);
  const deadline = Date.now() + Math.min(Math.max(Number(args.seconds) || (defending ? 30 : 90), 5), 90) * 1000;
  // Walled in on all four sides: there is no chase. The fight is with whatever comes within reach of the hand
  // (a hit needs reach, not sight), for as long as the call may last.
  const eye = () => bot.entity.position.offset(0, 1.62, 0);
  // from the eyes to the nearest point of the body, as the reach of a hand is measured (a wide body is in reach
  // long before its middle is)
  const gap = (e: any) => {
    const w = (e.width ?? 0.6) / 2, c = eye(), q = e.position;
    const dx = Math.max(q.x - w - c.x, 0, c.x - (q.x + w)), dy = Math.max(q.y - c.y, 0, c.y - (q.y + (e.height ?? 1.8))), dz = Math.max(q.z - w - c.z, 0, c.z - (q.z + w));
    return Math.hypot(dx, dy, dz);
  };
  // A dragon is hit on its parts, and only a blow to the head counts in full (anywhere else a quarter). The head is
  // the part numbered one after the dragon itself, some 6 blocks in front of the middle that the server tells of,
  // turned to the player it watches. The server measures the reach to that part (6 blocks from the eyes with its
  // allowance), so the blow is sent whenever the dragon is near enough for its head to be there.
  const struckAt = (e: any) => e.name === 'ender_dragon' ? { id: e.id + 1 } as any : e;
  const inReach = (e: any) => e.name === 'ender_dragon'
    ? Math.hypot(e.position.x - eye().x, e.position.z - eye().z) <= 11 && Math.abs(e.position.y - eye().y) <= 9
    : gap(e) <= 2.9;
  // (a boss shows its health as a bar on the screen: the one sure sign of whether blows land on it)
  const bars = () => ((bot as any).bossBars ?? []).map((b: any) => `; boss bar at ${(Number(b.health) * 100).toFixed(1)}%`).join('');
  // (an animal does not come to the player: for a pig one has to go out)
  const grazes = Object.values(bot.entities).some(e => matches(e) && /^(animal|passive|water_creature)$/.test(String(e.type)));
  // An enderman is 3 high: under a roof 2 high it cannot come nearer than the edge, where the hand reaches it and it
  // does not reach the player. So it is called over by meeting its eyes, and struck from where one stands.
  // (the body that defends itself does not give such a place up either)
  const upon = defending ? closingIn(bot, 8) : [];
  const nook = (t === 'enderman' || (upon.length > 0 && upon.every(e => (e.height ?? 1.9) > 2.2))) && underLowRoof(bot);
  // The fight from one spot, without a chase: walled in, under a low roof, up on a pillar, or because it was asked for.
  const fromHere = async (place: string) => {
    const up = place === 'pillar', calls = t === 'enderman' && place !== 'cell';
    const text = up ? 'from a pillar out of their reach' : `from a ${place === 'cell' ? 'walled-in position' : 'spot'} (no chase)`;
    // (from up there those around the foot of it are meant, whatever their height)
    const mine = (e: any) => defending ? e !== bot.entity && e.isValid !== false && isEnemy(bot, e) && MELEE.test(e.name ?? '') && Math.hypot(e.position.x - bot.entity.position.x, e.position.z - bot.entity.position.z) <= args.within! && Math.abs(e.position.y - bot.entity.position.y) < 6 : matches(e);
    try {
      const limit = Math.min(Math.max(Number(args.seconds) || (defending ? 20 : 60), 5), 90), until = Date.now() + limit * 1000;
      const began0 = Date.now();
      // (asked for no time of its own it does not stand about: 15 s with nothing in reach and it says where they are)
      const patient = defending || !!args.seconds || t === 'ender_dragon';
      let lastNear = began0;
      let lastHit = 0, lastSeen = Date.now(), lastHope = Date.now(), kills0 = kills;
      const struck = new Set<any>();
      const tell = () => ctx.progress(`${text}: fighting ${args.target} within reach (${kills}/${want} killed)`);
      tell();
      const hp0 = bot.health;
      while (kills < want && Date.now() < until) {
        ctx.check();
        // where nothing should reach: health that keeps falling means that something does
        if (bot.health <= hp0 - 6 || (bot.health <= 6 && hp0 > 6))
          throw new ActionError(`broke off at ${Math.round(bot.health)}/20 health (was ${Math.round(hp0)}) after ${hits} hits ${text}; what reached you: ${(bot as any).lastCause ?? 'unknown'}`,
            place === 'cell' ? 'look around your cell for the opening and close it, then eat and recover before fighting again' : 'get away or wall yourself in, then eat and recover before fighting again');
        // a death is reported a moment after the blow that caused it
        const fallen = kills0 + [...struck].filter(gone).length;
        if (fallen !== kills) { kills = fallen; tell(); continue; }
        // none left in the neighbourhood (a crystal that blew up, a herd gone): waiting on brings nothing
        if (Object.values(bot.entities).some(e => mine(e) && e.position.distanceTo(bot.entity.position) <= (t === 'ender_dragon' ? 300 : 32))) lastSeen = Date.now();
        else if (Date.now() - lastSeen > (defending ? 1500 : 4000)) break;
        const near = Object.values(bot.entities).filter(mine).filter(inReach).sort((a, b) => Number(struck.has(b)) - Number(struck.has(a)) || gap(a) - gap(b))[0] as any;   // (the one already hurt first)
        if (near) lastNear = Date.now();
        else if (!patient && Date.now() - lastNear > 15_000) break;
        if (near && Date.now() - lastHit > cooldown(bot)) {
          struck.add(near);
          const best = bestWeapon(bot), weapon = !nook && !up && sweepsNeutral(bot, near) ? bluntWeapon(bot) : best;
          if ((weapon || best) && await take(bot, weapon)) { lastHit = Date.now(); continue; }
          await bot.lookAt(near.position.offset(0, (near.height ?? 1.6) * (up ? 0.2 : 0.6), 0), true);
          shield.lower();
          bot.attack(struckAt(near));
          hits++; lastHit = Date.now();
        } else if (near && t !== 'ender_dragon' && Date.now() - lastHit > 50) shield.raise();
        else if (!near) {
          shield.lower();
          // (one that is angry comes by itself, and leaves again when it is looked at)
          const all = calls ? Object.values(bot.entities).filter(matches) : [];
          // (an angry one that does not find its way here is no reason to wait: the next one is called)
          const seen = Date.now() - Math.max(lastHit, began0) < 8000 && all.some(e => isHostile(e) && e.position.distanceTo(bot.entity.position) < 32) ? null : all.filter(e => !isHostile(e) && e.position.distanceTo(bot.entity.position) < 60 && !entityDirection(bot, e).includes('blocked')).sort((a, b) => gap(a) - gap(b))[0];
          (bot as any).stares = !!seen;
          // (up in a tree, say: they walk about below and none ever sees the player)
          if (seen || Object.values(bot.entities).some(e => mine(e) && isEnemy(bot, e) && e.position.distanceTo(bot.entity.position) < 24)) lastHope = Date.now();
          else if (calls && !defending && Date.now() - lastHope > 8000 && kills) break;
          else if (calls && !defending && Date.now() - lastHope > 8000) throw new ActionError(`no ${args.target} is in sight from ${fmtPos(bot.entity.position)}, none will come (${kills}/${want} killed)`, 'go to open ground nearer to them, in plain sight, and attack from there');
          if (seen) await bot.lookAt(seen.position.offset(0, 2.55, 0), true);
        }
        await sleep(50, ctx.signal);
      }
      await sleep(500, ctx.signal).catch(() => {});
      kills = kills0 + [...struck].filter(gone).length;
      const hpLeft = [...struck].map(e => e.isValid !== false && typeof e.health === 'number' ? e.health : null).find(h => h != null);
      const secs = Math.round((Date.now() - began0) / 1000);
      const next = kills < want && !defending && Object.values(bot.entities).filter(mine).filter(e => !struck.has(e) || !gone(e)).filter(e => gap(e) < 32).sort((a, b) => gap(a) - gap(b))[0];
      const note = `${text}: ${hits} hits on ${args.target} within reach${hpLeft != null ? `, its health now ${Math.round(hpLeft)}` : ''}${bars()}${next && !inReach(next) ? `; the nearest ${next.name} is ${gap(next).toFixed(1)}m away at ${fmtPos(next.position.floored())}${entityDirection(bot, next).includes('blocked') ? ', behind blocks' : ', in sight'}, your arm reaches 3m` : ''}`;
      if (!kills && hits && !defending && !bars()) throw new ActionError(`killed 0/${want} ${args.target} in ${secs}s (${note})`, 'it is still alive: attack again, or go about it another way');
      if (!kills && !hits && !defending) throw new ActionError(`no ${args.target} came within reach in ${secs}s (${note})`, calls ? 'none came: find one that stands in plain sight of this place, or go nearer to it first' : place === 'cell' ? 'you are walled in on four sides: open a side to chase, or wait where they pass' : 'go nearer to it, or wait where they pass');
      return `killed ${defending ? kills : `${kills}/${want}`} ${args.target} ${note}${up ? `; you stand on that pillar at ${fmtPos(bot.entity.position)}` : ''}`;
    } finally { (bot as any).stares = false; shield.lower(); }
  };
  // (and afterwards out for what they dropped, once none of them is left about)
  const andFetch = async (place: string) => {
    const text = await fromHere(place), at = bot.entity.position.floored();
    if (args.stay || !kills || closingIn(bot, 12, 6).length) return text;
    const got = await fetchDrops(ctx), here = bot.entity.position.floored();
    return `${here.equals(at) ? text : text.replace(/; you stand on that pillar.*/, '')}${got ? '; picked up what they dropped' : ''}`;
  };
  if (nook && !args.stay && !defending && !enclosureHint(bot)) return andFetch('spot');
  if (!grazes && (nook || (args.stay && (t !== 'enderman' || blowCost(bot, t) <= 2.5)) || enclosureHint(bot))) return fromHere(enclosureHint(bot) ? 'cell' : 'spot');
  // More of them than one, one that cannot be outrun, or little health left: up out of their reach first.
  const pillar = async (foes: any[]) => {
    if (!foes.length || !foes.every(e => ON_FOOT.test(e.name ?? ''))) return false;
    const need = pillarNeeded(bot, undefined, undefined, foes.some(e => (e.height ?? 1.9) > 2.5) ? 4 : 3) ?? pillarNeeded(bot);
    return need != null && (t !== 'enderman' || foes.some(e => inView(e, need))) && (need === 0 || await getUp(ctx, need));
  };
  // (a calm enderman comes only if it can be looked in the eye from up there)
  const inView = (e: any, up = 0) => {
    const from = eye().offset(0, up, 0), d = e.position.offset(0, 2.55, 0).minus(from), far = d.norm();
    return isEnemy(bot, e) || (far < 40 && !bot.world.raycast(from, d.scaled(1 / far), far));
  };
  // (what strikes weakly through this armour is no reason to climb: that costs more than the blows would)
  const foes = () => [...closingIn(bot, 8), ...(t === 'enderman' ? Object.values(bot.entities).filter(matches) : [])];
  const near = closingIn(bot, 8);
  let around = foes();
  const many = near.length >= 2 && near.reduce((n, e) => n + blowCost(bot, e.name), 0) >= 4, hard = around.some(e => inescapable(e) && blowCost(bot, e.name) > 2.5);
  // (none in plain sight: a short walk to where one of them is)
  for (let i = 0; i < 3 && !defending && !args.stay && hard && !around.some(e => inView(e)); i++, around = foes()) {
    const e = Object.values(bot.entities).filter(matches).filter(e => gap(e) < 32).sort((a, b) => gap(a) - gap(b))[i];
    if (!e) break;
    ctx.progress(`going to where the ${e.name} at ${fmtPos(e.position.floored())} can be seen`);
    const back = walkOnly(bot);
    try { await gotoGoal(ctx, new GoalInSight(bot, e), { label: `to where the ${e.name} is in sight`, stuckMs: 4000, thinkMs: 1500 }); }
    catch (err) { if (ctx.signal.aborted || !(err instanceof ActionError)) throw err; }
    finally { back(); }
  }
  if (!grazes && (many || hard || bot.health <= breakOff(bot, around)) && await pillar(around)) return andFetch('pillar');
  // No chase after what cannot be outrun and is somewhere else the next moment: it ends far off, among the others.
  if (!defending && hard) {
    if (around.some(e => isEnemy(bot, e) && gap(e) < 10)) return andFetch('spot');
    if (!around.some(e => inView(e))) throw new ActionError(`none of the ${around.length} ${args.target} about is in plain sight from here, so none can be called over`, 'go to within 20 m of one (find mob names them), then attack');
    const roof = SPARE.find(n => countItem(bot, n) >= 11);
    if (roof) {
      ctx.progress('putting up a roof to fight under');
      try { await (await import('./build.ts')).build(ctx, { item: roof, shape: 'roof' }); return await andFetch('spot'); }
      catch (err) { if (ctx.signal.aborted || !(err instanceof ActionError) || underLowRoof(bot)) throw err; }
    }
    throw new ActionError(`no pillar can be raised here to fight ${args.target} from (it takes 5 blocks and level ground round it), nor a roof (11 blocks)`,
      'get 16+ cobblestone or netherrack, or go to level, open ground');
  }
  // A fight does not change the world: the chase walks, it neither digs nor places blocks (a mob behind a wall
  // would otherwise be reached by opening the wall the player stands behind).
  let usual = walkOnly(bot);
  const health0 = bot.health;
  const fetched = new Set<any>();
  try {
  const hidden = (e: any) => entityDirection(bot, e).includes('blocked') ? 1 : 0;
  const struck = new Set<any>(), tally = () => { kills = [...struck].filter(gone).length; };
  // the ones that could not be reached: passed over while there are others
  const outOfReach = new Map<any, ActionError>();
  while (tally(), kills < want && Date.now() < deadline) {
    ctx.check();
    // one in sight before a nearer one behind a wall
    const target = Object.values(bot.entities).filter(matches).filter(e => !outOfReach.has(e) && !beyond(e) && e.position.distanceTo(bot.entity.position) <= 32)
      .sort((a, b) => hidden(a) - hidden(b) || gap(a) - gap(b))[0];
    if (!target) {
      if (defending) break;
      // (a herd is gone after as far as the server tells of it)
      const herd = Object.values(bot.entities).filter(matches).filter(e => !isHostile(e) && e.type !== 'player' && !outOfReach.has(e) && gap(e) < 100).sort((a, b) => gap(a) - gap(b))[0];
      if (herd) {
        // (what the last one dropped is not left behind; and no long walk begins that the time is too short for)
        if (kills) await fetchDrops(ctx);
        if (kills && Date.now() > deadline - gap(herd) * 250) break;
        ctx.progress(`going to the ${herd.name} at ${fmtPos(herd.position.floored())} (${kills}/${want} killed)`);
        try { await gotoGoal(ctx, new goals.GoalNear(herd.position.x, herd.position.y, herd.position.z, 6), { label: `to the ${herd.name}`, stuckMs: 6000 }); }
        catch (e) { if (ctx.signal.aborted || !(e instanceof ActionError)) throw e; outOfReach.set(herd, e); }
        continue;
      }
      if (kills) break;
      const far = Object.values(bot.entities).filter(matches).filter(beyond).sort((a, b) => gap(a) - gap(b))[0];
      if (far && gap(far) < 40) throw new ActionError(`the nearest ${args.target} is ${gap(far).toFixed(0)}m away at ${fmtPos(far.position.floored())}: a fight stays within ${GROUND}m of where it begins`,
        'let it come and fight it here, or choose a good spot nearer to it and begin there');
      throw [...outOfReach.values()][0] ?? new ActionError(`no ${args.target} within 32 blocks${far ? `; the nearest is ${gap(far).toFixed(0)}m away at ${fmtPos(far.position.floored())}` : ''}`);
    }
    const herd = Object.values(bot.entities).filter((e: any) => e.name === 'zombified_piglin' && target.name === 'enderman' && e.isValid !== false && e.position.distanceTo(target.position) < 4).length;
    if (herd && !hits && !isHostile(target)) throw new ActionError(`${herd} zombified piglin stand within 4m of the enderman: a sword blow sweeps them too, and then the whole group attacks`,
      'build shape=roof in its sight, some 10 m from the group, and attack from under it: it comes over by itself; or wait until they part');
    ctx.progress(`fighting ${target.name ?? target.username} (${kills}/${want} killed)`);
    (bot as any).pathfinder.setGoal(new goals.GoalFollow(target, 1.8), true);
    let approach = new ApproachProgress(6000);
    let lastHit = 0;
    let another = false, afoot = false, waited = 0, hopped = 0;
    while (target.isValid && Date.now() < deadline) {
      ctx.check();
      const d = gap(target);
      if (d > 40) break;
      if (beyond(target) && d > 3) { another = true; break; }
      if (defending && d > args.within! + 1) { another = true; break; }   // (driven off: no chase)
      // another one of them came within reach while this one is not: that one first
      if (d > 3 && Object.values(bot.entities).some((e: any) => e !== target && matches(e) && gap(e) <= 2.9 && !hidden(e))) { another = true; break; }
      // losing: a fight that has taken the health this low is left, not finished (a call made at low health is a last stand)
      // (two of them strike as often again: the same health is worth half as many seconds)
      const least = breakOff(bot, [target, ...closingIn(bot, 5).filter(e => e !== target)]);
      // (nor is one gone on with that only costs: health going and not one blow landed, as when swimming among crossbows)
      const vain = !hits && health0 - bot.health >= 5;
      if ((vain || (bot.health <= least && health0 > least)) && target.type !== 'player') {
        bot.pathfinder.setGoal(null);
        shield.lower();
        if (await pillar([target, ...closingIn(bot, 8).filter(e => e !== target)])) return await andFetch('pillar');
        // (standing on beside it while the next call is being thought about would finish what it began)
        await moveAway(ctx, { from: target.name, distance: 14 }).catch(() => { ctx.check(); });
        throw new ActionError(`broke off the fight with ${target.name} at ${Math.round(bot.health)}/20 health after ${hits} hits (${kills}/${want} killed) and drew back; it is ${target.isValid ? gap(target).toFixed(0) : '?'}m away`,
          'get away or wall yourself in now, then eat and recover before fighting again');
      }
      if (approach.stalled(d, 3.3, Date.now())) {
        const tp = target.position.floored();
        if (!fetched.has(target) && !isHostile(target) && target.type !== 'player') {
          fetched.add(target);
          ctx.progress(`going to the ${target.name} at ${fmtPos(tp)}`);
          usual();
          try { await gotoGoal(ctx, new goals.GoalNear(tp.x, tp.y, tp.z, 3), { label: `to the ${target.name}`, stuckMs: 6000 }); }
          catch (e) { if (ctx.signal.aborted || !(e instanceof ActionError)) throw e; }
          usual = walkOnly(bot);
          approach = new ApproachProgress(6000);
          (bot as any).pathfinder.setGoal(new goals.GoalFollow(target, 1.8), true);
          continue;
        }
        outOfReach.set(target, new ActionError(`no progress approaching ${args.target} for 6s (${d.toFixed(1)}m away at (${tp.x},${tp.y},${tp.z}))`,
          `a fight neither digs nor builds: walk there first with go_to x=${tp.x} y=${tp.y} z=${tp.z} range=3 (it climbs and digs its way), then attack again; or choose another target`, 'STUCK'));
        another = true;
        break;
      }
      // A creeper that has begun to swell goes off 1.5 s later: the shield, held up facing it, takes the whole blast.
      // With no shield the way out is distance.
      if (target.name === 'creeper' && (target.metadata as any)?.[16] === 1 && d < 7) {
        bot.pathfinder.setGoal(null);
        if (bot.inventory.slots[45]?.name !== 'shield') {
          await moveAway(ctx, { from: 'creeper', distance: 12 }).catch(() => { ctx.check(); });
          throw new ActionError(`the creeper began to swell and there is no shield to hold up: drew back (${hits} hits so far)`, 'come back at it, or leave it');
        }
        const hp = bot.health;
        while (target.isValid && (target.metadata as any)?.[16] === 1) {
          await bot.lookAt(target.position.offset(0, 1.2, 0), true);
          shield.raise();
          await sleep(50, ctx.signal);
        }
        await sleep(150, ctx.signal);
        shield.lower();
        if (!target.isValid) { blown = `it blew up against the shield (hp ${Math.round(hp)}→${Math.round(bot.health)})`; dead.add(target); struck.add(target); break; }
        (bot as any).pathfinder.setGoal(new goals.GoalFollow(target, 1.8), true);
        continue;
      }
      // A blaze burns bright before its three shots: behind the shield, facing them, nothing of it arrives. Then it rests for 5 s.
      const shots = shotsAt(bot);
      const charging = Object.values(bot.entities).filter((e: any) => e.name === 'blaze' && e.isValid !== false && (Number(e.metadata?.[16]) & 1) && e.position.distanceTo(bot.entity.position) < 40 && !hidden(e))
        .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position));
      const from = shots[0] ?? charging[0];
      if (from && bot.inventory.slots[45]?.name === 'shield' && (shots[0] || target.name === 'blaze')) {
        if (!afoot) { bot.pathfinder.setGoal(null); afoot = true; }
        bot.clearControlStates();
        await bot.lookAt(from.position.offset(0, from === shots[0] ? 0.2 : 0.9, 0), true);
        shield.raise(); waited = Date.now();
        approach = new ApproachProgress(6000);   // (standing behind the shield is not a stalled chase)
        await sleep(25, ctx.signal);
        continue;
      }
      // Against short arms: strike at the full length of one's own, step back out of theirs while the arm rests, and let
      // them come. Whoever of them is nearest is the one struck, also when it is of another kind than the one asked for.
      const foes = Object.values(bot.entities).filter((e: any) => e !== bot.entity && e.isValid !== false && (e === target || isEnemy(bot, e)) && MELEE.test(e.name ?? '') &&
        Math.abs(e.position.y - bot.entity.position.y) < 2.5 && e.position.distanceTo(bot.entity.position) < 7 && (e === target || !hidden(e))) as any[];
      const nearest = foes.sort((a, b) => gap(a) - gap(b))[0];
      if (nearest && gap(nearest) < 5.5 && !hidden(nearest) && (nearest !== target || MELEE.test(target.name ?? ''))) {
        if (!afoot) { bot.pathfinder.setGoal(null); bot.clearControlStates(); afoot = true; waited = Date.now(); }
        const g = gap(nearest), ready = Date.now() - lastHit > cooldown(bot), up = Date.now() - hopped;
        const sweeps = sweepsNeutral(bot, nearest), room = bot.blockAt(bot.entity.position.offset(0, 2, 0))?.boundingBox === 'empty', hop = ready && g <= 2.95 && sweeps && room;
        const best = bestWeapon(bot), weapon = sweeps && !room ? bluntWeapon(bot) : best;
        if ((weapon || best) && await take(bot, weapon)) lastHit = Date.now();
        await bot.lookAt(nearest.position.offset(0, (nearest.height ?? 1.6) * 0.7, 0), true);
        // (off the ground a blow does not sweep; the server knows of the jump a tick or two later)
        const jump = hop && bot.entity.onGround && up > 500;
        bot.setControlState('jump', jump);
        if (jump) { shield.lower(); hopped = waited = Date.now(); }
        else if (ready && g <= 2.95 && (!hop || (!bot.entity.onGround && up > 120))) {
          if (matches(nearest)) struck.add(nearest);
          shield.lower(); bot.attack(nearest); hits++; lastHit = waited = Date.now();
        } else if (g < 2.6) {
          // (from one that is quicker than a walker a step back gains nothing and costs the shield)
          const way = !foes.some(quicker) ? stepBack(p => bot.blockAt(p) as any, bot.entity.position, foes.map(e => e.position)) : null;
          if (way) { shield.lower(); steer(bot, way); } else { steer(bot, null); shield.raise(); }
          waited = Date.now();
        } else if (g > 3 && Date.now() - waited > 700) {
          // it does not come (it has not noticed, or it waits): go up to it
          shield.lower();
          const me = bot.entity.position, to = nearest.position.minus(me), l = Math.hypot(to.x, to.z) || 1;
          const ground = carriesAt(p => bot.blockAt(p) as any, me.y, 1)(me.x + to.x / l * 0.8, me.z + to.z / l * 0.8);
          steer(bot, ground ? new Vec3(to.x / l, 0, to.z / l) : null);
        } else { steer(bot, null); if (!ready || g > 3) shield.raise(); }
        await sleep(25, ctx.signal);
        continue;
      }
      if (afoot) { afoot = false; bot.clearControlStates(); (bot as any).pathfinder.setGoal(new goals.GoalFollow(target, 1.8), true); }
      // The blow of a player who knows how: struck while falling from a jump it does half as much again.
      const since = Date.now() - lastHit, rested = since > cooldown(bot), sweeps = sweepsNeutral(bot, target);
      const falling = !bot.entity.onGround && bot.entity.velocity.y < -0.1;
      const canJump = bot.entity.onGround && !(bot.entity as any).isInWater && [2, 3].every(y => bot.blockAt(bot.entity.position.offset(0, y, 0))?.boundingBox === 'empty');
      if (d < 3 && canJump && since > 200 && since < 1500 && target.name !== 'creeper') { bot.setControlState('jump', true); setTimeout(() => bot.setControlState('jump', false), 60); }
      if (d < 3 && rested && (falling || ((!canJump || since > cooldown(bot) + 450) && (!sweeps || since > 3000)) || target.name === 'creeper')) {
        // the pathfinder puts a tool or a scaffolding block in the hand while following: a hit with that does 1 damage
        const weapon = bestWeapon(bot);
        // (changing the held item restarts the attack cooldown: the next hit waits for it)
        if (weapon && bot.heldItem?.type !== weapon.type) { await bot.equip(weapon, 'hand').catch(() => {}); lastHit = Date.now(); continue; }
        await bot.lookAt(target.position.offset(0, (target.height ?? 1.6) * 0.8, 0), true);
        shield.lower();
        bot.setControlState('sprint', false);
        struck.add(target);
        bot.attack(target);
        hits++; lastHit = Date.now();
      } else if (d < (target.name === 'creeper' ? 5 : 3.5) && !(rested && d < 3)) {
        shield.raise();
        if (since > 100) await bot.lookAt(target.position.offset(0, (target.height ?? 1.6) * 0.8, 0), true);
      } else if (d >= 3.5) shield.lower();
      await sleep(50, ctx.signal);
    }
    (bot as any).pathfinder.setGoal(null);
    if (afoot) bot.clearControlStates();
    if (dead.has(target)) struck.add(target);
    tally();
    if (gone(target)) continue;
    else if (another || defending) { await sleep(50, ctx.signal); continue; }
    else if (!target.isValid && !kills)
      throw new ActionError(`${args.target} left tracking range without a confirmed death`, 'check observations and inventory before counting it toward the task');
    else break;
  }
  await sleep(400, ctx.signal).catch(() => {});
  tally();
  await fetchDrops(ctx);
  if (!kills && defending) return hits ? `held them off with ${hits} hits; none of them is near any more` : 'nothing came within reach to strike';
  if (!kills) throw new ActionError(`did not kill ${args.target} (${hits} hits)`, 'it may have fled or be out of reach');
  // (fewer than asked for: say what became of the rest)
  const rest = kills < want && !defending && args.count ? Object.values(bot.entities).filter(matches).sort((a, b) => gap(a) - gap(b)) : null;
  const left = rest ? `/${want}` : '', where = !rest ? '' : rest.length ? `; ${rest.length} more about, the nearest ${gap(rest[0]).toFixed(0)}m away at ${fmtPos(rest[0].position.floored())}, not reached` : '; no more of them about';
  return `killed ${kills}${left} ${args.target} with ${hits} hits (weapon: ${w?.name ?? 'fist'})${where}${blown ? '; ' + blown : ''}`;
  } finally { usual(); shield.lower(); (bot as any).clearControlStates?.(); }
}

export async function sleepInBed(ctx: ActionContext, _args: {}): Promise<string> {
  const { bot } = ctx;
  if (String(bot.game.dimension).replace(/^minecraft:/, '') !== 'overworld')
    throw new ActionError('cannot safely sleep outside the overworld');
  const find = () => bot.findBlocks({ matching: b => b.name.endsWith('_bed'), maxDistance: 32, count: 64 });
  const free = (ps: Vec3[]) => ps.map(p => bot.blockAt(p)).find(b => {
    if (!b) return false;
    const state = b.getProperties();
    return state.part === 'head' && !state.occupied;
  });
  let beds = find(), bed = free(beds);
  // a bed in the bag is there to be slept in
  const carried = bot.inventory.items().find(i => i.name.endsWith('_bed'))?.name;
  if (!bed && carried) {
    const { placeNearby } = await import('./build.ts');
    const at = await placeNearby(ctx, carried);
    ctx.progress(`placed the ${carried} at ${fmtPos(at)}`);
    await waitFor(() => !!(bed = free(beds = find())), 2000);   // (the half with the pillow is told of a moment later)
  }
  if (!bed && beds.length) throw new ActionError('no unoccupied bed within 32 blocks', 'look for a free bed elsewhere or place your own');
  if (!bed) throw new ActionError('no bed within 32 blocks', 'craft a bed (3 wool of one color + 3 planks) and place it');
  await gotoGoal(ctx, new goals.GoalNear(bed.position.x, bed.position.y, bed.position.z, 2), { label: 'to the bed' });
  ctx.check();
  const current = bot.blockAt(bed.position);
  if (!current || current.name !== bed.name) throw new ActionError('bed moved while approaching');
  // (a minute before nightfall the bed is worth the wait)
  const dusk = () => { const t = bot.time.timeOfDay; return !(bot.isRaining && bot.thunderState > 0) && t > 11300 && t < 12542; };
  if (dusk()) ctx.progress('waiting beside the bed for nightfall');
  for (const end = Date.now() + 65_000; dusk() && Date.now() < end; ) await sleep(500, ctx.signal);
  const says: string[] = [], hear = (m: any, kind: string) => { if (kind !== 'chat') says.push(String(m)); };
  bot.on('message', hear as any);
  try { await bot.sleep(current); }
  catch (err: any) { throw new ActionError(`cannot sleep: ${says[0] ? `the game says: ${says[0]}` : err.message}`, /obstruct/i.test(says[0] ?? '') ? 'dig away what lies over the two halves of the bed' : /monsters/i.test(err.message) ? 'kill or move away from nearby monsters first' : /day|time/i.test(err.message) ? 'you can only sleep at night or during thunderstorms' : undefined); }
  finally { bot.off('message', hear as any); }
  ctx.progress('sleeping');
  while (bot.isSleeping) { await sleep(500, ctx.signal).catch(async (e) => { await bot.wake().catch(() => {}); throw e; }); }
  // spawn point is set by sleeping
  ctx.memory.setPlace('bed', ctx.body.server, String(bot.game.dimension).replace('minecraft:', ''), bed.position, 'respawn point');
  // (the server tells the time a second late)
  if (!await waitFor(() => bot.time.timeOfDay < 12541 || bot.time.timeOfDay > 23458, 2000))
    throw new ActionError(`woken before morning (hp ${Math.round(bot.health)}/20); the spawn point is set at the bed`, 'something struck or the bed was taken: see what is near, close the room, then sleep again');
  return 'slept through the night; spawn point set at the bed';
}

export async function give(ctx: ActionContext, args: { player: string; item: string; count?: number }): Promise<string> {
  const { bot } = ctx;
  const name = resolveItemName(bot, args.item);
  const have = name ? countItem(bot, name) : 0;
  if (!name || !have) throw new ActionError(`no ${args.item} in inventory`);
  const count = Math.min(args.count ?? have, have);
  const e = bot.players[args.player]?.entity;
  if (!e) throw new ActionError(`player ${args.player} is not in view`, 'go to their last known position or ask for coordinates');
  ctx.progress(`walking to ${args.player}`);
  await gotoGoal(ctx, new goals.GoalNear(e.position.x, e.position.y, e.position.z, 1), { label: `to ${args.player}` });
  const d = bot.entity.position.distanceTo(e.position);
  if (d > 4) throw new ActionError(`could only get within ${Math.round(d)}m of ${args.player}`, `ask ${args.player} to come closer, or meet somewhere reachable`);
  // count what the player actually picks up
  let picked = 0;
  const onCollect = (collector: any, collected: any) => {
    if (collector === e) { const it = collected.getDroppedItem?.(); if (it?.name === name) picked += it.count; }
  };
  bot.on('playerCollect', onCollect);
  try {
    await bot.lookAt(e.position.offset(0, 1.2, 0), true);
    await bot.toss(bot.registry.itemsByName[name].id, null, count);
    await waitFor(() => picked >= count, 4000);
  } finally { bot.removeListener('playerCollect', onCollect); }
  // keep the thrower from re-collecting its own toss right away
  if (picked < count) return `tossed ${count} ${name} toward ${args.player}; they picked up ${picked} so far (the rest lies on the ground next to them)`;
  return `gave ${count} ${name} to ${args.player} (they picked it up)`;
}

export async function drop(ctx: ActionContext, args: { item?: string; count?: number; items?: string[]; toward?: { x: number; y: number; z: number } }): Promise<string> {
  const { bot } = ctx;
  // several kinds in one call (clearing junk): all of each
  const wanted = args.items?.length ? args.items.map(item => ({ item, count: undefined as number | undefined })) : [{ item: String(args.item ?? ''), count: args.count }];
  const done: string[] = [], missing: string[] = [];
  // throw toward the most open side, so the items land away from the feet
  const f = standsAt(bot);
  const free = (v: Vec3) => bot.blockAt(v)?.boundingBox === 'empty';
  let dir = new Vec3(0, 0, 1), run = -1;
  for (const d of [new Vec3(0, 0, -1), new Vec3(1, 0, 0), new Vec3(0, 0, 1), new Vec3(-1, 0, 0)]) {
    let n = 0;
    while (n < 4 && free(f.plus(d.scaled(n + 1))) && free(f.plus(d.scaled(n + 1)).offset(0, 1, 0))) n++;
    if (n > run) { run = n; dir = d; }
  }
  // thrown toward a place (to a mob, through a window, across a gap): aimed there, and the thrower stays where it is
  const aim = args.toward ? new Vec3(args.toward.x + 0.5, args.toward.y + 0.5, args.toward.z + 0.5) : null;
  await bot.lookAt(aim ?? bot.entity.position.offset(dir.x * 3, 1.62, dir.z * 3), true);
  // the server throws along the direction it last heard of: the turn goes out with the next movement packets
  await bot.waitForTicks(4);
  const landing = bot.entity.position.plus(dir.scaled(Math.min(run, 3))), lay = new Set(Object.keys(bot.entities));
  for (const w of wanted) {
    ctx.check();
    const name = resolveItemName(bot, w.item);
    const have = name ? countItem(bot, name) : 0;
    if (!name || !have) { missing.push(w.item); continue; }
    const count = Math.min(w.count ?? have, have);
    await bot.toss(bot.registry.itemsByName[name].id, null, count);
    done.push(`${count} ${name}`);
  }
  if (!done.length) throw new ActionError(`no ${missing.join(', ')} in inventory`);
  if (aim) return `threw ${done.join(', ')} toward ${fmtPos(aim.floored())}${missing.length ? `; not in inventory: ${missing.join(', ')}` : ''}`;
  // (pickup leaves it where it is)
  await sleep(150, ctx.signal);
  for (const [id, e] of Object.entries(bot.entities)) if (!lay.has(id) && e.name === 'item' && e.position.distanceTo(bot.entity.position) < 6) (e as any).thrownAway = true;
  // What lies within a block of the player is picked up again after 2 s: walk away from where it landed.
  // (on foot: a cell is not dug open for it)
  const usual = walkOnly(bot);
  try { await gotoGoal(ctx, new goals.GoalInvert(new goals.GoalNear(landing.x, landing.y, landing.z, 5)), { label: 'away from the dropped items', stuckMs: 4000, thinkMs: 500 }); }
  catch (e) { if (ctx.signal.aborted) throw e; } finally { usual(); }
  const back = bot.entity.position.distanceTo(landing) < 2.5;
  if (back) return `dropped ${done.join(', ')}, but there is no room to step away here: they will be picked up again. Drop them in a more open place, or put them in a chest`;
  return `dropped ${done.join(', ')} at ${fmtPos(landing.floored())} (whoever walks within a block of there picks them up again)${missing.length ? `; not in inventory: ${missing.join(', ')}` : ''}`;
}

export async function chest(ctx: ActionContext, args: { mode: 'deposit' | 'withdraw' | 'list'; position?: { x: number; y: number; z: number }; items?: { item: string; count?: number }[] }): Promise<string> {
  const { bot } = ctx;
  // Shared world: deposit and withdraw only in chests the bot placed; other players' chests are theirs.
  const own = (bot as any).protectBuilds && args.mode !== 'list';
  const dim = String(bot.game.dimension).replace('minecraft:', '');
  const isChest = (b: { name: string } | null) => !!b && ['chest', 'barrel', 'trapped_chest'].includes(b.name);
  const target = args.position;
  const pos = target ? new Vec3(target.x, target.y, target.z) : bot.findBlocks({ matching: isChest, maxDistance: 24, count: 64 })
    .filter(p => !own || isBuilt(bot, p))
    .sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position))[0];
  if (!pos) throw new ActionError(`no ${own ? 'chest of your own' : 'chest'} within 24 blocks`, 'craft a chest (8 planks) and place it');
  if (pos.distanceTo(bot.entity.position) > 24) throw new ActionError('chest is too far away', 'use go_to first');
  const verify = () => {
    ctx.check();
    const block = bot.blockAt(pos);
    if (!block) throw new ActionError('chest location not loaded');
    if (!isChest(block)) {
      ctx.memory.recordStorage(ctx.body.server, dim, pos, new Map());
      throw new ActionError(`no chest at ${fmtPos(pos)}`);
    }
    if (own && !isBuilt(bot, pos)) throw new ActionError('not your chest');
    return block;
  };
  verify();
  await gotoGoal(ctx, new goals.GoalNear(pos.x, pos.y, pos.z, 2), { label: 'to the chest' });
  const cb = verify();
  // (from the bag only: what is worn and asked for by name comes off first)
  for (const { item } of args.mode === 'deposit' ? args.items ?? [] : []) { const name = resolveItemName(bot, item); if (name && !bot.inventory.items().some(i => i.name === name)) if (bot.inventory.emptySlotCount()) await takeOff(bot, name); }
  const c = await bot.openContainer(cb);
  try {
    ctx.check();
    const contents = () => {
      const m = new Map<string, number>();
      for (const it of c.containerItems()) m.set(it.name, (m.get(it.name) ?? 0) + it.count);
      ctx.memory.recordStorage(ctx.body.server, dim, pos, m);
      return [...m].map(([k, v]) => `${k} ${v}`).join(', ') || 'empty';
    };
    if (args.mode === 'list') return `chest at ${fmtPos(cb.position)} contains: ${contents()}`;
    const done: string[] = [], not: string[] = [];
    const held = () => { const m = new Map<string, number>(); for (const it of c.items()) m.set(it.name, (m.get(it.name) ?? 0) + it.count); return m; };
    const stored = (name: string) => c.containerItems().filter(i => i.name === name).reduce((s, i) => s + i.count, 0);
    const list = args.items?.length ? args.items
      : args.mode === 'withdraw' ? [...new Set(c.containerItems().map(i => i.name))].map(item => ({ item, count: undefined as number | undefined }))
      : [...held()].filter(([k]) => !/_(pickaxe|axe|sword|shovel|hoe|helmet|chestplate|leggings|boots)$/.test(k)).map(([item]) => ({ item, count: undefined as number | undefined }));
    for (const { item, count } of list) {
      ctx.check();
      const name = resolveItemName(bot, item), there = name ? (args.mode === 'deposit' ? held().get(name) ?? 0 : stored(name)) : 0;
      if (!name || !there) { not.push(`${item} (none ${args.mode === 'deposit' ? 'in the bag' : 'in it'})`); continue; }
      const n = Math.min(count ?? there, there), id = bot.registry.itemsByName[name].id;
      const had = stored(name);
      try { await (args.mode === 'deposit' ? c.deposit(id, null, n) : c.withdraw(id, null, n)); done.push(`${name} ${n}`); }
      catch (err: any) {
        ctx.check();
        // (the stack that did not fit is still on the cursor: closed like that, it falls to the ground)
        const w = c as any, back = args.mode === 'deposit' ? [w.inventoryStart, w.inventoryEnd] : [0, w.inventoryStart];
        if (w.selectedItem) await (bot as any).putSelectedItemRange?.(back[0], back[1], w, null).catch(() => {});
        const moved = Math.abs(stored(name) - had);
        if (moved) done.push(`${name} ${moved} of ${n}`);
        not.push(`${moved ? `the other ${n - moved} ` : ''}${name} (${/full/i.test(err.message) ? (args.mode === 'deposit' ? 'the chest is full' : 'your bag is full') : err.message})`);
      }
    }
    ctx.check();
    ctx.memory.setPlace('storage', ctx.body.server, dim, cb.position, 'chest');
    const text = `${args.mode}: ${done.join(', ') || 'nothing'}${not.length ? `; not: ${not.join(', ')}` : ''}; chest now: ${contents()}`;
    if (not.length && !done.length) throw new ActionError(text);
    return text;
  } finally { c.close(); }
}

export function say(bot: Bot, text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  for (let i = 0; i < clean.length && i < 1200; i += 240) bot.chat(clean.slice(i, i + 240));
  return 'said it';
}
