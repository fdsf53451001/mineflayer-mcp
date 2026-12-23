import { watchLandmarks } from '../perception/landmarks.ts';
import { CONTACT, watchContact } from './contact.ts';
import { Vec3 } from 'vec3';
import mineflayer, { type Bot } from 'mineflayer';
import pf from 'mineflayer-pathfinder';
import { EventBus } from './events.ts';
import { clouds, daylightPhase, isEnemy, isHostile, searchByDistance, JUNK } from '../perception/world.ts';
import { entityDirection } from '../perception/observe.ts';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { log, dataDir } from '../util/log.ts';
import type { Config } from '../config.ts';

const { pathfinder, Movements } = pf as any;

// a place where the player died, and for how many seconds its drops have been in loaded chunks since
export type Death = { pos: Vec3; dim: string; aged: number; by?: string; nth?: number };
export interface Body {
  bot: Bot;
  events: EventBus;
  name: string;
  ready: Promise<void>;
  stopped?: boolean;
  online?: boolean;   // in the world now (false between a lost connection and the next spawn)
  idle?: () => boolean;   // nothing goes on: the player is to stay where it is
  server: string;
}

// Creates the mineflayer bot, wires world events into the EventBus. Reconnects with backoff.
export function createBody(cfg: Config, name: string, events = new EventBus()): Body {
  let resolveReady!: () => void;
  const ready = new Promise<void>(r => (resolveReady = r));
  const body: Body = { bot: null as any, events, name, ready, server: `${cfg.host}:${cfg.port}` };

  const connect = (attempt = 0) => {
    if (body.stopped) return;
    const bot = mineflayer.createBot({
      host: cfg.host, port: cfg.port, username: name, auth: 'offline', version: cfg.version === 'auto' ? undefined : cfg.version,
      checkTimeoutInterval: 60_000, hideErrors: false,
    });
    body.bot = bot;
    bot.loadPlugin(pathfinder);
    (bot as any).protectBuilds = !!cfg.protectBuilds;

    bot.once('spawn', () => {
      log(name, `spawned at ${bot.entity.position.floored()}`);
      holdPlace(bot, () => !!body.idle?.());
      searchByDistance(bot);
      configureMovements(bot);
      // minecraft-data for 1.21.x files ores, obsidian and the like under the tier tag ("incorrect_for_wooden_tool")
      // instead of mineable/pickaxe, so a pickaxe counts as bare hands on them: every dig waits 8x too long with a
      // diamond pickaxe (obsidian 75s for 9.4s). All blocks under those tags are pickaxe blocks.
      for (const b of bot.registry.blocksArray as any[]) if (/^incorrect_for_\w+_tool$/.test(b.material ?? '')) b.material = 'mineable/pickaxe';
      avertGaze(bot);
      wireEvents(bot, events);
      body.online = true;
      resolveReady();
    });
    bot.on('kicked', (reason: any) => {
      log(name, 'kicked:', typeof reason === 'string' ? reason : JSON.stringify(reason));
      events.emit('disconnect', `kicked: ${kickText(reason)}`, { kicked: true });
    });
    let failed = '';
    bot.on('error', (err: any) => { failed = String(err.code ?? err.message); log(name, 'error:', failed, err.message); });
    bot.on('end', (reason: string) => {
      body.online = false;
      if (failed) reason = `${reason}, ${failed}`;
      log(name, `disconnected (${reason})${body.stopped ? "" : "; reconnecting"}`);
      events.emit('disconnect', `disconnected: ${reason}`);
      if (body.stopped) return;
      setTimeout(() => connect(attempt + 1), Math.min(30_000, 3000 * (attempt + 1)));
    });
  };
  connect();
  return body;
}

// The words in what a server says when it throws somebody out: plain text, or text components in one of two encodings.
function kickText(reason: any): string {
  const words = (x: any): string[] => typeof x === 'string' ? [x] : Array.isArray(x) ? x.flatMap(words) : x && typeof x === 'object' ? ['translate', 'text', 'value', 'with', 'extra', ''].flatMap(k => words(x[k])) : [];
  let r = reason;
  if (typeof r === 'string') try { r = JSON.parse(r); } catch { /* plain text */ }
  return (words(r).filter(Boolean).join(' ') || JSON.stringify(reason)).slice(0, 200);
}

export function stopBody(body: Body) {
  body.stopped = true;
  try { body.bot.quit(); } catch { /* ignore */ }
}

// terrain no player built (good enough to tell a hillside from a wall); logs and cobblestone are left out on purpose
export const FLOWER = /^(dandelion|poppy|blue_orchid|allium|azure_bluet|.*_tulip|oxeye_daisy|cornflower|lily_of_the_valley|wither_rose|torchflower|sunflower|lilac|rose_bush|peony|pink_petals|wildflowers|(red|brown)_mushroom|(crimson|warped)_fungus|.*_sapling|(open|closed)_eyeblossom|firefly_bush|cactus_flower|sweet_berry_bush)$/;
const NATURAL = /^(dirt|coarse_dirt|grass_block|podzol|mycelium|rooted_dirt|mud|clay|sand|red_sand|gravel|snow|snow_block|powder_snow|ice|stone|deepslate|andesite|diorite|granite|tuff|calcite|dripstone_block|netherrack|soul_sand|soul_soil|end_stone|moss_block|.*_ore|short_grass|tall_grass|fern|large_fern|dead_bush|vine|.*_leaves|sugar_cane|kelp|kelp_plant|seagrass|tall_seagrass)$/;
export function isNaturalBlock(name: string): boolean { return NATURAL.test(name) || FLOWER.test(name); }

export function configureMovements(bot: Bot) {
  const m = new Movements(bot);
  m.allowSprinting = true;
  m.allowParkour = false;   // a jump over a gap is a fall when it misses, and the route search does not weigh what is below
  m.liquidCost = 4;   // prefer land: swimming is slow and the bot cannot hold its breath forever
  // water plants are water to swim through: read as empty air, a kelp bed is a hole no route crosses
  for (const n of ['kelp', 'kelp_plant', 'seagrass', 'tall_seagrass', 'bubble_column']) {
    const b = bot.registry.blocksByName[n];
    if (b) m.liquids.add(b.id);
  }
  // never tunnel through what the bot built itself (walls, roofs, fields): only an explicit dig removes those
  const built = builtBlocks(bot);
  // (but for one who is dying behind them: moveAway sets it for the way out of a harmful cloud)
  m.exclusionAreasBreak.push((b: any) => (built.get(buildKey(bot, b.position)) === b.name ? (bot as any).throughOwnWalls ? 1 : 100 : 0));
  m.canOpenDoors = true;
  // doors are for opening, never for digging through (breaking either half drops the whole door)
  for (const b of bot.registry.blocksArray) if (/_door$|_fence_gate$/.test(b.name)) m.blocksCantBreak.add(b.id);
  m.canDig = true;
  m.allow1by1towers = true;
  m.allowFreeMotion = false;
  m.maxDropDown = 4;
  // (a cell of a chunk that is not loaded comes without a position)
  m.exclusionAreasStep.push((b: any) => CONTACT.has(b.name) ? 100 : 0);
  // magma, a campfire, a cactus hurt whoever stands on them: the cell above is as bad (30 for the feet cell: crossed only when there is no other way)
  m.exclusionAreasStep.push((b: any, all: any) => b.position && CONTACT.has(all.getBlock(b.position, 0, -1, 0).name) ? 30 : 0);
  // The body does not keep to the middle of its cell: beside fire, lava or a cactus it is burnt or pricked in passing.
  const sides = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  m.exclusionAreasStep.push((b: any, all: any) => b.position && sides.some(([dx, dz]) => { const n = all.getBlock(b.position, dx, 0, dz).name; return n === 'lava' || CONTACT.has(n); }) ? 3 : 0);
  // Beside an edge with lava at the bottom one slip or one knock ends everything carried: rather tunnel, or go round.
  const lavaBelow = (b: any, all: any): boolean => b.lavaBelow ??= b.name === 'lava' || (!!b.position && b.boundingBox !== 'block' && lavaBelow(all.getBlock(b.position, 0, -1, 0), all));
  m.exclusionAreasStep.push((b: any, all: any) => b.position && /nether/.test(bot.game?.dimension ?? '') && sides.slice(0, 4).some(([dx, dz]) => lavaBelow(all.getBlock(b.position, dx, 0, dz), all)) ? 20 : 0);
  // A harmful cloud takes more each second than a detour costs (it grows a little while one is on the way).
  let seen = { at: 0, all: [] as ReturnType<typeof clouds> };
  m.exclusionAreasStep.push((b: any) => {
    if (Date.now() - seen.at > 500) seen = { at: Date.now(), all: clouds(bot) };
    return b.position && seen.all.some(c => b.position.y + 1.8 > c.entity.position.y && b.position.y < c.entity.position.y + 0.5 && Math.hypot(b.position.x + 0.5 - c.entity.position.x, b.position.z + 0.5 - c.entity.position.z) < c.radius + 1) ? 15 : 0;
  });
  // The open air of the Nether leads down to the lava sea: a route stays about as high as its two ends (gotoGoal sets it).
  m.exclusionAreasStep.push((b: any) => b.position?.y < ((bot as any).routeFloor ?? -Infinity) && /nether/.test(bot.game?.dimension ?? '') ? 10 : 0);
  // A fight or a flight keeps to its own ground: a chase that follows a mob down a slope ends at the bottom of it, hurt
  // and among whatever lives there (attack and moveAway set it; 100 = not at all).
  m.exclusionAreasStep.push((b: any) => b.position?.y < ((bot as any).fightFloor ?? -Infinity) ? 100 : 0);
  // no bridge over lava or over a drop: a bridge that runs out of blocks, or one knock on it, ends in the fall.
  // Crossing either is a decision for build, with blocks counted beforehand.
  // (building up from where one stands is no bridge: a high pillar costs a little more than the way round it)
  m.exclusionAreasPlace.push((b: any, all: any) => {
    const up = all.from && b.position.x === all.from.x && b.position.z === all.from.z;
    for (let d = 1; d <= 5; d++) {
      const under = all.getBlock(b.position, 0, -d, 0);
      if (under.name === 'lava') return 1000;
      if (under.boundingBox === 'block') return 0;
    }
    return up ? 2 : 1000;
  });
  // The floor a move ends on must hold: sand or gravel hanging over a hole falls with whoever steps on it or digs
  // beside it, and a drop onto a stalagmite hurts twice as much as one onto rock.
  for (const b of bot.registry.blocksArray) if (/^red_sand$|_concrete_powder$/.test(b.name)) m.gravityBlocks.add(b.id);
  const holds = (at: (d: number) => any, drop: number) => {
    let d = 1, floor = at(d);
    if (floor.name === 'pointed_dripstone') return drop < 2;
    if (!floor.canFall) return true;
    while (floor.canFall) floor = at(++d);
    return floor.boundingBox === 'block';
  };
  // A cost only makes such a move the last choice, and with no other way A* still takes it: drop those moves.
  m.getNeighbors = function (this: any, node: any) {
    this.from = node;
    return Movements.prototype.getNeighbors.call(this, node).filter((n: any) => n.cost < 1000 && holds(d => this.getBlock(n, 0, -d, 0), node.y - n.y));
  };
  const reg = bot.registry;
  // blocks the pathfinder may use to bridge/pillar
  m.scafoldingBlocks = JUNK
    .map(n => reg.itemsByName[n]?.id).filter((x): x is number => x != null);
  // A portal is entered only on purpose (enter_portal): a walk that ends or passes inside one changes dimension.
  // Powder snow swallows and freezes whoever steps in, a wither rose poisons.
  for (const n of ['nether_portal', 'end_portal', 'powder_snow', 'wither_rose']) { const b = reg.blocksByName[n]; if (b) m.blocksToAvoid.add(b.id); }
  // never dig through containers/utility blocks the player may have placed
  for (const n of ['chest', 'crafting_table', 'furnace', 'bed', 'white_bed', 'red_bed', 'barrel', 'torch', 'glass']) {
    const b = reg.blocksByName[n];
    if (b) m.blocksCantBreak.add(b.id);
  }
  // what cannot be put back is never dug on the way somewhere: a broken spawner or portal frame is gone for good
  // (dig, by coordinates, still breaks them)
  for (const n of ['spawner', 'trial_spawner', 'vault', 'end_portal_frame', 'budding_amethyst', 'reinforced_deepslate']) {
    const b = reg.blocksByName[n];
    if (b) m.blocksCantBreak.add(b.id);
  }
  // shared world: other players' builds are made of anything, so walking may only dig natural terrain
  // (told apart by place as well: where moveAway lifts the ban for one's own walls, those of others stay whole)
  const foreign: number[] = (bot as any).bannedByProtection = [];
  if ((bot as any).protectBuilds) {
    for (const b of reg.blocksArray) if (!isNaturalBlock(b.name) && !m.blocksCantBreak.has(b.id)) { m.blocksCantBreak.add(b.id); foreign.push(b.id); }
    m.exclusionAreasBreak.push((b: any) => (!isNaturalBlock(b.name) && built.get(buildKey(bot, b.position)) !== b.name ? 100 : 0));
  }
  (bot as any).pathfinder.setMovements(m);
  (bot as any).usualMovements = m;
  // Tunnelling eats pickaxes: a route through 70 blocks of stone spends a third of an iron one. Soft rock (stone,
  // deepslate and softer) is dug with the fastest pickaxe that has plenty of use left; a good one that is worn goes
  // back to being kept for ore, and the stone one takes over.
  const pf = (bot as any).pathfinder, fastest = pf.bestHarvestTool.bind(pf);
  const plenty = (i: any) => (i.durabilityUsed ?? 0) <= 0.7 * (i.maxDurability ?? 0);
  pf.bestHarvestTool = (block: any) => {
    const best = fastest(block);
    if (!best || !/^(iron|diamond|netherite)_pickaxe$/.test(best.name) || (block.hardness ?? 99) > 3) return best;
    const items = bot.inventory.items();
    for (const kind of ['netherite', 'diamond', 'iron']) {
      const good = items.find(i => i.name === `${kind}_pickaxe` && plenty(i));
      if (good) return good;
    }
    return items.find(i => i.name === 'stone_pickaxe') ?? best;
  };
  (bot as any).pathfinder.thinkTimeout = 5000;   // then it walks as far as it knows the way, and searches on from there
  (bot as any).pathfinder.tickTimeout = 40;   // of the 50 of a tick: the player stands still for it
}

// blocks that change by themselves all the time: not worth remembering
const NOISE = /^(water|lava|fire|soul_fire|air|cave_air|void_air|bubble_column|kelp|kelp_plant|seagrass|tall_seagrass|short_grass|tall_grass|fern|large_fern|snow)$|_leaves$|_sapling$|^(wheat|carrots|potatoes|beetroots|sweet_berry_bush|cocoa|bamboo|sugar_cane|cactus|vine|cave_vines|cave_vines_plant)$|redstone|repeater|comparator|piston|observer|hopper|_door$|_trapdoor$|_fence_gate$|lever|_button$|_pressure_plate$|note_block|furnace|chest|barrel|daylight_detector|lamp/;
function watchChanges(bot: Bot) {
  // what a walk digs and places on its way is the player's own work too
  // (told about by the library before or after the change itself arrives)
  const by = new Map<string, number>();
  const own = (b: any) => { if (!b?.position) return; if (by.size > 500) by.clear(); by.set(b.position.toString(), Date.now()); };
  // (what the body lay in is left behind with the world it was in)
  bot.on('respawn', () => { if (bot.entity) Object.assign(bot.entity, { isInLava: false, isInWater: false, isInWeb: false }); });
  bot.on('spawn', () => { bot.removeListener('diggingCompleted', own); bot.on('diggingCompleted', own); });   // (the library drops them all at a death)
  bot.on('diggingCompleted', own);
  bot.on('blockPlaced' as any, (_old: any, b: any) => own(b));
  bot.on('blockUpdate', (oldB: any, newB: any) => {
    if (!oldB || !newB || oldB.name === newB.name || !bot.entity) return;
    if (NOISE.test(oldB.name) && NOISE.test(newB.name)) return;
    const p = newB.position.clone(), from = oldB.name, to = newB.name;
    if (p.distanceTo(bot.entity.position) > 16) return;
    const dimension = bot.game.dimension, at = Date.now();
    // the bot's own digging and placing is logged where it happens (just after the server's update arrives)
    setTimeout(() => {
      if (bot.game.dimension !== dimension) return;
      const recent = worldChanges(bot).slice(-30);
      if (recent.some(c => c.by === 'me' && c.x === p.x && c.y === p.y && c.z === p.z && Date.now() - c.t < 5000)) return;
      if (builtBlocks(bot).get(buildKey(bot, p)) === to) return;
      if (Math.abs((by.get(p.toString()) ?? 0) - at) < 1500) { const dug = NOISE.test(to); return noteChange(bot, { by: 'me', kind: dug ? 'dug' : 'placed', name: dug ? from : to, x: p.x, y: p.y, z: p.z }); }
      noteChange(bot, { by: 'other', kind: 'changed', name: from, to, x: p.x, y: p.y, z: p.z });
    }, 1500);
  });
}

// A door or gate that a walk opened is shut again behind the player: animals, crops and the bed lie behind it.
export function closeBehind(bot: Bot) {
  const opened = new Map<string, { p: Vec3; through: boolean; at: number }>();
  bot.on('path_opened' as any, (p: Vec3) => { opened.set(`${p}`, { p, through: false, at: Date.now() }); });
  bot.on('physicsTick', () => {
    for (const [k, o] of opened) {
      const b = bot.blockAt(o.p), mid = o.p.offset(0.5, 0, 0.5), d = bot.entity.position.xzDistanceTo(mid);
      if (d < 0.7) o.through = true;
      if (!b || !/_door$|_fence_gate$/.test(b.name) || d > 4 || Date.now() - o.at > 20_000) { opened.delete(k); continue; }
      if (!o.through || d < 1.1 || (b.getProperties() as any).open !== true || Object.values(bot.entities).some(e => e !== bot.entity && e.name !== 'item' && e.position.distanceTo(mid) < 1.2)) continue;
      opened.delete(k);
      // (without turning the head: the walk goes on)
      void (bot as any)._genericPlace(b, new Vec3(0, 1, 0), { forceLook: 'ignore', swingArm: 'right' }).catch(() => {});
    }
  });
}

// The hardest blow each kind of mob has dealt through the armour now worn: what the next one will cost.
const worn = (bot: Bot) => [5, 6, 7, 8].map(i => bot.inventory?.slots[i]?.name ?? '').join();
export function noteBlow(bot: Bot, name: string, amount: number) {
  const b = (bot as any).blows;
  const all = b?.armor === worn(bot) ? b : ((bot as any).blows = { armor: worn(bot), by: new Map<string, number>() });
  all.by.set(name, Math.max(all.by.get(name) ?? 0, amount));
}
export function blowOf(bot: Bot, name?: string): number {
  const b = (bot as any).blows;
  return b?.armor === worn(bot) ? b.by.get(name ?? '') ?? 0 : 0;
}

// Beside lava or a fall that hurts, feet go slowly: a sneaking player does not step off an edge, and a walk that
// cuts a corner there ends in it. Only on the level or uphill (sneaking also keeps one from stepping down).
export function watchFeet(bot: Bot) {
  let path: any[] = [], sneaking = false;
  bot.on('path_update' as any, (r: any) => { path = r.path; });
  for (const e of ['path_reset', 'path_stop', 'goal_reached']) bot.on(e as any, () => { path = []; });
  const at = (x: number, y: number, z: number) => bot.blockAt(new Vec3(x, y, z), false);
  const deadly = (x: number, y: number, z: number) => {
    if (at(x, y, z)?.boundingBox === 'block' || at(x, y + 1, z)?.name === 'lava') return at(x, y, z)?.name === 'lava';
    for (let d = 0; d <= 6; d++) {
      const b = at(x, y - d, z);
      if (b?.name === 'lava') return true;
      if (b && (b.boundingBox === 'block' || b.name === 'water')) return false;
    }
    return true;
  };
  bot.on('physicsTick', () => {
    const pf = (bot as any).pathfinder, next = path[0], me = bot.entity?.position;
    const cell = me?.offset(0, 0.01, 0).floored();
    const careful = !!(pf?.goal && next && cell && bot.entity.onGround && !pf.isMining?.() && !pf.isBuilding?.() && !next.toBreak?.length && !next.toPlace?.length && next.y >= cell.y - 0.01
      && Math.floor(next.y + 0.01) === cell.y && [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]].some(([dx, dz]) => deadly(cell.x + dx, cell.y, cell.z + dz)));
    if (careful) { bot.setControlState('sprint', false); bot.setControlState('jump', false); if (!sneaking) { bot.setControlState('sneak', true); sneaking = true; } }
    else if (sneaking) { bot.setControlState('sneak', false); sneaking = false; }
  });
}

// Mineflayer emits spawn before it applies the first update_health packet.
// A saved health value is the baseline, even when the bot logs in injured.
export function watchVitals(bot: Bot, ev: EventBus, lastFall: () => number) {
  const checkContact = watchContact(bot);
  let lastHp: number | undefined = bot.health, lastFood: number | undefined = bot.food;
  let hit: { at: number; source: Bot['entity'] } | undefined;
  bot.on('entityHurt', (victim, source) => {
    if (victim && victim === bot.entity) hit = source ? { at: Date.now(), source } : undefined;
  });
  // The way out of the End after the dragon: the server shows the credits and waits for the client to close them.
  // (mineflayer answers too, but under a field name this protocol does not have, so the server never gets it)
  (bot as any)._client?.on('game_state_change', (p: any) => {
    if (p.reason === 'win_game') (bot as any)._client.write('client_command', { actionId: 'perform_respawn' });
  });
  bot.on('death', () => { lastHp = lastFood = hit = undefined; });
  bot.on('health', () => {
    const hp = bot.health, food = bot.food;
    if (lastHp == null || lastFood == null) {
      lastHp = hp; lastFood = food;
      return;
    }
    if (hp < lastHp - 0.01) {
      const contact = checkContact();
      const RANGED = ['skeleton', 'stray', 'bogged', 'parched', 'pillager', 'blaze', 'ghast', 'witch', 'drowned'];
      const reported = hit && Date.now() - hit.at < 500 ? hit.source : undefined;
      hit = undefined;
      // Wither, poison and fire go on hurting whatever one does: say so, blame no mob, and let the action (eating, walling in) go on.
      const has = (name: string) => { const id = (bot.registry as any)?.effectsByName?.[name]?.id; return id != null && !!((bot.entity as any)?.effects ?? {})[id]; };
      const lasting = reported || contact || (bot.entity as any)?.isInLava ? undefined
        : has('Wither') ? 'the wither effect' : has('Poison') ? 'poison' : (Number((bot.entity as any)?.metadata?.[0]) & 1) ? 'burning' : undefined;
      // (a cloud is laid to the mob that made it, wherever that is by now)
      const cloud = !lasting && !contact && (clouds(bot)[0]?.edge ?? 9) < 1 && !(reported && reported.position.distanceTo(bot.entity.position) < 8);
      const src = lasting || cloud ? undefined : reported ?? nearestHostile(bot, 6) ?? Object.values(bot.entities).find(x => RANGED.includes(x.name ?? '') && threatPosition(x).distanceTo(bot.entity.position) < 20);
      const amount = +(lastHp - hp).toFixed(1), head = bot.entity?.position && bot.blockAt(bot.entity.position.offset(0, 1.62, 0));
      const cause = lasting ? lasting === 'burning' ? 'burning: 1 a second, up to 15 s more after lava, 8 after fire; water ends it' : `${lasting}, wears off` : cloud ? 'the harmful cloud you stand in' : contact ? 'touching ' + contact : src ? `${reported ? 'from' : 'near'} ${src.name} ${Math.round(threatPosition(src).distanceTo(bot.entity.position))}m away` :
        bot.oxygenLevel < 1 ? 'drowning' : Date.now() - lastFall() < 1500 ? 'fall damage' :
        (bot.entity as any).isInLava ? 'lava' : head?.boundingBox === 'block' ? `your head is inside ${head.name}: dig it` : food === 0 ? 'starving' : 'unknown cause';
      (bot as any).lastCause = cause;
      if (reported && !cloud && src?.name) { noteBlow(bot, src.name, amount); (reported as any).struckMe = Date.now(); }
      ev.emit('hurt', `took ${amount} damage (hp ${hp.toFixed(0)}/20, ${cause})`, { amount, hp, cause, source: contact ? undefined : src?.name }, !lasting);
      if (hp <= 6 && lastHp > 6) ev.emit('low_health', `health is low: ${hp.toFixed(0)}/20`, { hp }, true);
    }
    if (hp >= 20 && lastHp < 20) ev.emit('recovery', 'health is full');
    else if (hp > 0 && hp < 20 && food < 18 && lastFood >= 18)
      ev.emit('recovery', `normal regeneration stopped at ${hp.toFixed(1)} health, food ${food}/20`);
    if (food <= 6 && lastFood > 6) ev.emit('hunger', `hungry: food ${food}/20 (health stops regenerating below 18)`, { food }, true);
    lastHp = hp; lastFood = food;
  });
}

// A current carries off whoever stands in it, into lava even: a player that digs, or waits for the next call, swims
// against it. (with the keys alone: the eyes stay on what is being dug)
export function holdPlace(bot: Bot, idle: () => boolean) {
  let spot: Vec3 | null = null, pressed = false;
  const wet = (p: Vec3) => (bot.entity as any).isInWater || [0.1, -0.4].some(y => bot.blockAt(p.offset(0, y, 0))?.name === 'water');
  const hold = (off: Vec3 | null) => {
    const yaw = bot.entity.yaw, ahead = off ? -off.x * Math.sin(yaw) - off.z * Math.cos(yaw) : 0, right = off ? off.x * Math.cos(yaw) - off.z * Math.sin(yaw) : 0;
    bot.setControlState('forward', ahead > 0.1); bot.setControlState('back', ahead < -0.1);
    bot.setControlState('right', right > 0.1); bot.setControlState('left', right < -0.1);
    pressed = !!off;
  };
  bot.on('physicsTick', () => {
    const me = bot.entity?.position, still = !!me && bot.health > 0 && (!!(bot as any).targetDigBlock || (bot as any).holding || idle());
    if (!still || !wet(me)) spot = null; else spot ??= me.clone();
    const off = spot ? spot.minus(me) : null, away = !!off && Math.hypot(off.x, off.z) > 0.25;
    if (away || pressed) hold(away ? off : null);
  });
}

// Maintain buoyancy even while a cancelled action clears controls or the
// client has not called again yet. Re-arm once the bot has caught its breath.
export function watchBreathing(bot: Bot, ev: EventBus) {
  let recovering = false;
  let pressed = false;
  const release = () => {
    if (pressed) bot.setControlState('jump', false);
    pressed = false;
    recovering = false;
  };
  bot.on('death', release);
  bot.on('breath', () => {
    if (bot.oxygenLevel >= 18) { release(); return; }
    if (recovering || bot.oxygenLevel > 9 || bot.health <= 0) return;
    recovering = true;
    ev.emit('drowning', `running out of air (${bot.oxygenLevel}/20), swimming up`, {}, true);
  });
  // In lava nothing else matters: swim up, whatever the running action is doing with the controls.
  bot.on('physicsTick', () => { if ((bot.entity as any)?.isInLava && bot.health > 0) bot.setControlState('jump', true); });
  bot.on('physicsTick', () => {
    if (!recovering || !bot.entity) return;
    if (!(bot.entity as any).isInWater && bot.entity.onGround) { release(); return; }
    if (!bot.getControlState('jump')) {
      bot.setControlState('jump', true);
      pressed = true;
    }
  });
}

// Hysteresis avoids duplicate alerts while preserving escalation as a mob closes in.
export function threatLevel(previous: number, distance: number) {
  if (distance > 12) return 0;
  if (distance <= 6) return 2;
  if (distance <= 8) return Math.max(previous, 1);
  return previous;
}

function wireEvents(bot: Bot, ev: EventBus) {
  watchChanges(bot);
  let lastPhase = '';
  const near = new Map<number, number>();
  // track fall height so damage can be attributed to falling
  let airTop = bot.entity.position.y, lastFall = 0;
  bot.on('move', () => {
    if (!bot.entity.onGround) airTop = Math.max(airTop, bot.entity.position.y);
    else { if (airTop - bot.entity.position.y > 3) lastFall = Date.now(); airTop = bot.entity.position.y; }
  });

  bot.on('chat', (username: string, message: string) => {
    if (username === bot.username) return;
    const addressed = message.toLowerCase().includes(bot.username.toLowerCase());
    ev.emit('chat', `${username}: "${message}"`, { from: username, text: message, whisper: false, addressed }, true);
  });
  bot.on('whisper', (username: string, message: string) => {
    if (username === bot.username) return;
    ev.emit('chat', `${username} (whisper): "${message}"`, { from: username, text: message, whisper: true, addressed: true }, true);
  });

  watchVitals(bot, ev, () => lastFall);
  // a tool that breaks is news: the walk or dig goes on with a worse one, or with the bare hand
  (bot.inventory as any).on('updateSlot', (_slot: number, old: any, now: any) => {
    if (now || !old?.maxDurability || (old.durabilityUsed ?? 0) < old.maxDurability - 2) return;
    setTimeout(() => {
      const items = bot.inventory?.items() ?? [], kind = old.name.split('_').pop();
      if (items.some(i => i.name === old.name && ((i as any).durabilityUsed ?? 0) >= old.maxDurability - 2)) return;   // (only moved)
      const left = items.filter(i => i.name.endsWith(`_${kind}`)).map(i => i.name);
      ev.emit('info', `your ${old.name} broke; ${left.length ? `left: ${left.join(', ')}` : `no ${kind} left`}`);
    }, 300);
  });

  watchBreathing(bot, ev);
  closeBehind(bot);
  watchFeet(bot);
  watchLandmarks(bot, ev);

  let died = false;
  bot.on('death', () => {
    died = true;
    const p = bot.entity.position.floored();
    const by = (bot.entity as any).isInLava ? 'lava' : String((bot as any).lastCause ?? 'unknown cause').replace(/^(from|near) (\S+).*/, '$2');
    const graves: { pos: any; dim: string }[] = (bot as any).graves ??= [];
    const here = graves.filter(g => g.dim === bot.game.dimension && g.pos.distanceTo(p) < 40).length + 1;
    graves.push({ pos: p, dim: bot.game.dimension });
    ((bot as any).deaths ??= []).push({ pos: p, dim: bot.game.dimension, aged: 0, by, nth: here } satisfies Death);
    ev.emit('death', `you died at (${p.x},${p.y},${p.z}) in ${bot.game.dimension} (${by}${here > 1 ? `; death number ${here} within 40 m of there` : ''}); everything you carried dropped there. The 5 minutes the drops last run only while you are in that dimension and near: while you are away there is no hurry, so re-arm fully before you go back`, { pos: p }, true);
  });
  // drops age only in loaded chunks: the ones around a player (128 m, with a margin)
  const ageing = setInterval(() => {
    const me = bot.entity?.position, all = (bot as any).deaths as Death[] | undefined;
    if (!me || !all?.length) return;
    for (const d of all) if (d.dim === bot.game.dimension && Math.max(Math.abs(d.pos.x - me.x), Math.abs(d.pos.z - me.z)) <= 160) d.aged++;
    // (been there, and nothing lies there any more: that is done with)
    const drops = Object.values(bot.entities).filter(e => e.name === 'item' && e.isValid !== false);
    (bot as any).deaths = all.filter(d => d.aged < 300 && !(d.dim === bot.game.dimension && d.aged > 3 && d.pos.distanceTo(me) < 6 && !drops.some(e => e.position.distanceTo(d.pos) < 12))).slice(-4);
  }, 1000);
  bot.once('end', () => clearInterval(ageing));
  // The respawn packet precedes the new position and also occurs on transfers.
  // wireEvents is attached during the initial spawn, so this runs only on later spawns.
  bot.on('spawn', () => {
    // After a death the server's new player holds hotbar slot 0 and does not say so, while mineflayer keeps the
    // old slot and so never sends a change: every placement then uses the wrong (empty) slot and is refused.
    if (bot.quickBarSlot != null) bot._client.write('held_item_slot', { slotId: bot.quickBarSlot });
    // (nor does it say that the new player breathes and does not burn)
    if (died) { died = false; bot.oxygenLevel = 20; (bot.entity as any).metadata = []; }
    ev.emit('respawn', `spawned in ${bot.game.dimension} at ${bot.entity.position.floored()}`);
  });

  bot.on('playerCollect', (collector: any, collected: any) => {
    if (collector !== bot.entity) return;
    const item = collected.getDroppedItem?.();
    if (item) ev.emit('pickup', `picked up ${item.name} ×${item.count}`, { item: item.name, count: item.count });
  });

  // a fireball in flight toward the player (a dragon's, a ghast's): what it does where it lands is escaped by not
  // being there, and it lands sooner than a client answers
  bot.on('entitySpawn', (e: any) => {
    if (!/^(dragon_fireball|fireball)$/.test(e.name ?? '') || !bot.entity) return;
    const p0 = e.position.clone();
    setTimeout(() => {
      if (!bot.entity || e.isValid === false) return;
      const go = e.position.minus(p0), to = bot.entity.position.minus(p0), d = to.norm();
      if (d > 80 || (go.norm() > 0.05 && go.dot(to) / (go.norm() * Math.max(d, 0.1)) < 0.9)) return;
      ev.emit('incoming', `a ${e.name} is flying at you from ${Math.round(d)}m ${dirTo(bot, p0)}`, { name: e.name, id: e.id }, true);
    }, 200);
  });

  // in lava: told at once, and again while it stays in it
  let burnt = 0;
  bot.on('physicsTick', () => {
    if (!(bot.entity as any)?.isInLava || bot.health <= 0 || Date.now() - burnt < 1000) return;
    // (through an end portal, over the lava of its room: the player is in the other world before it gets there)
    if ([0, 1, 2, 3, 4, 5].some(y => bot.blockAt(bot.entity.position.offset(0, y, 0))?.name === 'end_portal')) return;
    burnt = Date.now();
    ev.emit('incoming', 'you are in lava', { name: 'lava' }, true);
  });

  // a creeper that has begun to swell goes off 1.5 s later: told at once, once per swelling
  const swelling = new Set<number>();
  bot.on('physicsTick', () => {
    for (const e of Object.values(bot.entities)) {
      if (e.name !== 'creeper') continue;
      if ((e.metadata as any)?.[16] !== 1 || e.position.distanceTo(bot.entity.position) > 7) { swelling.delete(e.id); continue; }
      if (swelling.has(e.id)) continue;
      swelling.add(e.id);
      ev.emit('incoming', `a creeper ${e.position.distanceTo(bot.entity.position).toFixed(1)}m ${dirTo(bot, e.position)} is about to explode`, { name: 'creeper', id: e.id }, true);
    }
  });

  // periodic checks: hostile mobs approaching, day phase changes
  const timer = setInterval(() => {
    if (!bot.entity) return;
    for (const e of Object.values(bot.entities)) {
      if (e === bot.entity || !isHostile(e)) continue;
      // a piglin leaves alone whoever wears a piece of gold armour: its coming near is no warning then
      if (isHostile(e) && !isEnemy(bot, e)) continue;
      const pos = threatPosition(e);
      const d = pos.distanceTo(bot.entity.position);
      const previous = near.get(e.id) ?? 0;
      const level = threatLevel(previous, d);
      // one behind rock or a wall is no news until it comes into sight
      if (level > previous && entityDirection(bot, e).includes('blocked')) continue;
      if (level > previous) {
        near.set(e.id, level);
        ev.emit('hostile_near', `${e.name} approaching, ${Math.round(d)}m ${dirTo(bot, pos)}`, { name: e.name, dist: d, id: e.id }, d <= 6);
      } else if (d > 12) near.delete(e.id);
    }
    for (const id of near.keys()) if (!bot.entities[id]) near.delete(id);
    // where each player was last in view: go_to player walks there when they are out of sight
    const seen: Map<string, typeof bot.entity.position> = (bot as any).playersSeen ??= new Map();
    for (const [name, pl] of Object.entries(bot.players)) if (pl.entity && name !== bot.username) seen.set(name, pl.entity.position.clone());
    const t = bot.time?.timeOfDay ?? 0;
    const phase = daylightPhase(t);
    if (lastPhase && phase !== lastPhase && String(bot.game.dimension).endsWith('overworld')) {   // (there is no night elsewhere)
      const text = phase === 'dusk' ? 'sunset: night starts in under a minute (hostile mobs spawn in the dark)'
        : phase === 'night' ? 'night has started' : phase === 'dawn' ? 'dawn: day is coming' : 'it is day';
      ev.emit('time', text, { phase }, phase === 'dusk');
    }
    lastPhase = phase;
  }, 1000);
  bot.once('end', () => clearInterval(timer));
}

// Riding entities can retain their last independent position until dismount.
function threatPosition(e: Bot['entity']) {
  return e.vehicle?.isValid && e.vehicle.passengers.includes(e) ? e.vehicle.position : e.position;
}

export function nearestHostile(bot: Bot, range: number) {
  let best: any = null, bd = range;
  for (const e of Object.values(bot.entities)) {
    if (e === bot.entity || !isHostile(e)) continue;
    const d = threatPosition(e).distanceTo(bot.entity.position);
    if (d <= bd) { bd = d; best = e; }
  }
  return best;
}

export function dirTo(bot: Bot, pos: { x: number; z: number; y?: number }): string {
  const dx = pos.x - bot.entity.position.x, dz = pos.z - bot.entity.position.z;
  if (Math.abs(dx) < 1.5 && Math.abs(dz) < 1.5) return pos.y != null && pos.y < bot.entity.position.y ? 'below' : 'here';
  const a = (Math.atan2(dx, -dz) * 180) / Math.PI;   // 0 = north (−z), 90 = east (+x)
  const names = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  return names[Math.round(((a + 360) % 360) / 45) % 8];
}

// Keep existing overworld keys readable without rewriting old saves.
function buildKey(bot: Bot, p: { x: number; y: number; z: number }) {
  const dim = String(bot.game?.dimension ?? 'overworld').replace(/^minecraft:/, '');
  return `${dim === 'overworld' ? '' : dim + ':'}${p.x},${p.y},${p.z}`;
}

// Blocks this bot placed: "x,y,z" -> block name (kept per bot; capped). A cell counts as the bot's own only while
// it still holds that block, so a block someone else put there later is not treated as the bot's work.
// Kept by bot name and saved in data/<bot>/built.json: a reconnect makes a new mineflayer bot and a restart a new
// process, and a bot that forgot its own walls could not leave its own shelter in a shared world (protectBuilds).
const built = new Map<string, Map<string, string>>();
const builtFile = (bot: Bot) => path.join(dataDir(bot.username), 'built.json');
export function builtBlocks(bot: Bot): Map<string, string> {
  let m = built.get(bot.username);
  if (!m) {
    try { m = new Map<string, string>(Object.entries(JSON.parse(readFileSync(builtFile(bot), 'utf8')))); } catch { m = new Map(); }
    built.set(bot.username, m);
  }
  return m;
}
const saving = new Set<string>();
function saveBuilt(bot: Bot) {
  if (saving.has(bot.username)) return;
  saving.add(bot.username);
  setTimeout(() => {
    saving.delete(bot.username);
    try { writeFileSync(builtFile(bot), JSON.stringify(Object.fromEntries(builtBlocks(bot)))); } catch (e: any) { log(bot.username, 'could not save built.json:', e?.message); }
  }, 2000).unref();
}
// What changed in the world near the bot, by the bot or by anyone/anything else, so it can remember what it did
// and notice what others did (a player repairing a wall, a creeper crater). Kept in memory, newest last.
export interface WorldChange { t: number; by: 'me' | 'other'; kind: 'dug' | 'placed' | 'changed'; name: string; to?: string; x: number; y: number; z: number }
const changesByWorld = new WeakMap<Bot, Map<string, WorldChange[]>>();
export function worldChanges(bot: Bot): WorldChange[] {
  let worlds = changesByWorld.get(bot);
  if (!worlds) changesByWorld.set(bot, worlds = new Map());
  const dim = bot.game?.dimension ?? 'overworld';
  let changes = worlds.get(dim);
  if (!changes) worlds.set(dim, changes = []);
  return changes;
}
export function noteChange(bot: Bot, c: Omit<WorldChange, 't'>) {
  const a = worldChanges(bot); a.push({ t: Date.now(), ...c }); if (a.length > 3000) a.splice(0, 1500);
}
// "dug stone×9 at x=10..13 y=60..61 z=20..29; placed cobblestone×3 at ..."
export function describeChanges(list: WorldChange[], max = 6): string {
  const groups = new Map<string, WorldChange[]>();
  for (const c of list) { const k = c.kind === 'changed' ? `${c.name}→${c.to}` : `${c.kind} ${c.name}`; (groups.get(k) ?? groups.set(k, []).get(k)!).push(c); }
  const span = (v: number[]) => { const a = Math.min(...v), b = Math.max(...v); return a === b ? `${a}` : `${a}..${b}`; };
  // newest first: what just happened matters more than what happened most
  return [...groups].sort((a, b) => Math.max(...b[1].map(c => c.t)) - Math.max(...a[1].map(c => c.t))).slice(0, max).map(([k, cs]) =>
    `${k}×${cs.length} at ${cs.length === 1 ? `(${cs[0].x},${cs[0].y},${cs[0].z})` : `x=${span(cs.map(c => c.x))} y=${span(cs.map(c => c.y))} z=${span(cs.map(c => c.z))}`}`).join('; ')
    + (groups.size > max ? `; and ${groups.size - max} more kinds` : '');
}

export function markBuilt(bot: Bot, p: { x: number; y: number; z: number }) {
  const s = builtBlocks(bot);
  if (s.size > 50_000) s.clear();
  const b = bot.blockAt(p as any);
  if (!b || b.name === 'air') return;
  if (s.get(buildKey(bot, p)) !== b.name) noteChange(bot, { by: 'me', kind: 'placed', name: b.name, x: p.x, y: p.y, z: p.z });
  s.set(buildKey(bot, p), b.name);
  // two-block things: the other half is the bot's work too
  const props = b.getProperties() as any;
  const other = (q: { x: number; y: number; z: number }) => { const o = bot.blockAt(q as any); if (o && o.name === b.name) s.set(buildKey(bot, q), o.name); };
  if (props.half === 'lower' || props.half === 'upper') other({ x: p.x, y: p.y + (props.half === 'lower' ? 1 : -1), z: p.z });
  if (/_bed$/.test(b.name) && props.facing) {
    const d: Record<string, [number, number]> = { north: [0, -1], south: [0, 1], west: [-1, 0], east: [1, 0] };
    const [dx, dz] = d[props.facing]; const k = props.part === 'foot' ? 1 : -1;
    other({ x: p.x + dx * k, y: p.y, z: p.z + dz * k });
  }
  saveBuilt(bot);
}
export function isBuilt(bot: Bot, p: { x: number; y: number; z: number }) {
  const name = builtBlocks(bot).get(buildKey(bot, p));
  return !!name && bot.blockAt(p as any)?.name === name;
}
// (also where it has become another block since: dirt that grass has spread onto)
export const everBuilt = (bot: Bot, p: { x: number; y: number; z: number }) => builtBlocks(bot).has(buildKey(bot, p));
export function unmarkBuilt(bot: Bot, p: { x: number; y: number; z: number }) { if (builtBlocks(bot).delete(buildKey(bot, p))) saveBuilt(bot); }

// An enderman turns on whoever looks it in the eyes (within 64 blocks), and a crowd of them kills in seconds. A walk,
// a dig or a pickup turns the head with no thought for who stands there: every turn of the head that would meet
// the eyes of one is lowered until it meets none, and a gaze held still is checked again as they move about.
function avertGaze(bot: Bot) {
  const look = bot.look.bind(bot);
  const clear = (yaw: number, pitch: number) => {
    const me = bot.entity;
    if (!me || (bot as any).stares) return pitch;   // (stares: meant to be met, from where it cannot come in)
    const eye = me.position.offset(0, (me as any).eyeHeight ?? 1.62, 0);
    const eyes = Object.values(bot.entities).filter((e: any) => e.name === 'enderman' && e.isValid !== false && e.position.distanceTo(me.position) < 64)
      .map((e: any) => e.position.offset(0, 2.55, 0).minus(eye));
    if (!eyes.length) return pitch;
    const meets = (p: number) => eyes.some(d => {
      const n = d.norm();
      if (n < 0.3) return false;
      const dot = (-Math.sin(yaw) * Math.cos(p) * d.x + Math.sin(p) * d.y - Math.cos(yaw) * Math.cos(p) * d.z) / n;
      return dot > 1 - Math.min(0.5, 0.1 / n);      // the game's own cone is 0.025/distance: four times as wide here
    });
    let p = pitch;
    while (p > -1.5 && meets(p)) p -= 0.1;
    return p;
  };
  bot.look = (yaw: number, pitch: number, force?: boolean) => look(yaw, clear(yaw, pitch), force);
  let n = 0;
  bot.on('physicsTick', () => {
    if (++n % 4 || !bot.entity) return;
    const p = clear(bot.entity.yaw, bot.entity.pitch);
    if (p !== bot.entity.pitch) look(bot.entity.yaw, p, true).catch(() => {});
  });
}
