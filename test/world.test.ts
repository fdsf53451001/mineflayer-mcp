// Actions run on a small world without a server (fake-world.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { world, Vec3 } from './fake-world.ts';
import { build, place } from '../src/actions/build.ts';
import { craft, smelt } from '../src/actions/craft.ts';
import { enterPortal, moveAway } from '../src/actions/movement.ts';
import { openings } from '../src/perception/room.ts';
import { searchByDistance, emptyHand } from '../src/perception/world.ts';
import { digBlockAt } from '../src/actions/gather.ts';

const noPath = () => { throw Object.assign(new Error('No path to the goal!'), { name: 'NoPath' }); };

test('a roof on open ground is whole from wherever in its cell the player stands', async () => {
  for (const x of [0.1, 0.35, 0.5, 0.68, 0.9]) for (const z of [0.1, 0.35, 0.5, 0.68, 0.9]) {
    const w = world({}, { cobblestone: 11 }, [x, 64, z]);
    assert.match(await build(w.ctx, { item: 'cobblestone', shape: 'roof' }), /placed 11\/11/, `at ${x}, ${z}`);
  }
});

test('and lies over the head of one that stands on soul sand', async () => {
  const w = world({ '0,63,0': 'soul_sand' }, { cobblestone: 20 }, [0.5, 63.875, 0.5]);
  await build(w.ctx, { item: 'cobblestone', shape: 'roof' });
  assert.equal(w.map.get('0,66,0'), 'cobblestone');
  assert.ok(!w.map.has('0,65,0'));
});

test('an item whose block has another name is placed once', async () => {
  const w = world({}, { redstone: 20 });
  assert.match(await place(w.ctx, { item: 'redstone' }), /^placed redstone at/);
  assert.equal(w.live()[0].count, 19);
});

function furnaces(w: any) {
  const all = new Map<string, any>();
  w.bot.openFurnace = async (b: any) => {
    const s = all.get(String(b.position)) ?? all.set(String(b.position), {}).get(String(b.position));
    const put = (slot: string) => async (id: number, _: any, n: number) => { const i = w.items.find((x: any) => x.type === id); i.count -= n; s[slot] = { name: i.name, count: n }; };
    return { inputItem: () => s.in, outputItem: () => null, fuelItem: () => s.fuel, close() {}, takeFuel: async () => {}, putFuel: put('fuel'), putInput: put('in') };
  };
  return all;
}

test('smelt leave=true shares a load over the furnaces only as far as the fuel goes round', async () => {
  const four = { '2,64,0': 'furnace', '2,64,1': 'furnace', '2,64,-1': 'furnace', '0,64,2': 'furnace' };
  const loads = async (inv: Record<string, number>) => { const w = world(four, inv), f = furnaces(w); await smelt(w.ctx, { item: 'raw_iron', leave: true }); return [...f.values()].filter(s => s.in).map(s => s.in.count); };
  assert.deepEqual(await loads({ raw_iron: 32, coal: 4 }), [8, 8, 8, 8]);
  assert.deepEqual(await loads({ raw_iron: 32, coal_block: 1 }), [32]);
  assert.deepEqual(await loads({ raw_iron: 20, coal: 3 }), [7, 7, 6]);
});

test('a new crafting table is not made out of what the work itself needs', async () => {
  const wall: Record<string, string> = { '6,64,0': 'crafting_table' };
  for (let y = 64; y < 68; y++) for (let z = -8; z < 9; z++) wall[`3,${y},${z}`] = 'stone';
  const w = world(wall, { oak_planks: 8 });
  w.bot.pathfinder.walk = async () => { if (!w.bot.pathfinder.movements.canDig) noPath(); w.bot.entity.position = new Vec3(5.5, 64, 0.5); };
  assert.match(await craft(w.ctx, { item: 'chest' }), /^crafted chest/);
});

test('one that falls into the portal on the way to its edge has gone through', async () => {
  const c: Record<string, string> = {};
  for (let x = 10; x <= 12; x++) for (let z = -1; z <= 1; z++) { c[`${x},64,${z}`] = 'end_portal'; c[`${x},63,${z}`] = 'air'; }
  for (let z = -1; z <= 1; z++) c[`9,64,${z}`] = 'end_portal_frame';
  const w = world(c, {});
  w.bot.pathfinder.walk = async () => { w.bot.game.dimension = 'the_end'; w.bot.entity.position = new Vec3(100.5, 64, 0.5); };
  assert.match(await enterPortal(w.ctx, { block: 'end_portal' }), /from overworld to the_end/);
});

test('a block the current has carried the player away from is not dug', async () => {
  const c: Record<string, string> = {};
  for (let x = -3; x <= 12; x++) for (let z = -2; z <= 2; z++) for (const y of [64, 65, 66]) c[`${x},${y},${z}`] = 'water';
  Object.assign(c, { '3,64,0': 'iron_ore', '4,64,0': 'stone', '4,65,0': 'air', '4,66,0': 'air' });
  const w = world(c, { iron_pickaxe: 1 });
  w.bot.entity.isInWater = true;
  w.bot.pathfinder.walk = async () => { w.bot.entity.position = new Vec3(-7.5, 64, 0.5); noPath(); };
  await assert.rejects(digBlockAt(w.ctx, new Vec3(3, 64, 0)));
  assert.ok(!w.log.some((l: string) => l.startsWith('dig ')));
});

const mob = (w: any, id: number, name: string, x: number, y: number, z: number) => { w.bot.entities[id] = { id, name, type: 'hostile', position: new Vec3(x, y, z), height: 1.8, isValid: true, metadata: [], velocity: new Vec3(0, 0, 0) }; };

test('with water on every other side the way from a creeper is through the water, not toward it', async () => {
  const c: Record<string, string> = {};
  for (let x = -14; x <= 14; x++) for (let z = -14; z <= 14; z++) if (x > 1 || z > 1) c[`${x},63,${z}`] = 'water';
  const w = world(c, {});
  mob(w, 7, 'creeper', -3, 64, -3);
  let goal: any; w.bot.pathfinder.walk = async (g: any) => { goal = g; w.bot.entity.position = new Vec3(g.x, 64, g.z); };
  await moveAway(w.ctx, { from: 'creeper', distance: 16 });
  assert.ok(goal.x - 0.5 + (goal.z - 0.5) > 0, `went to ${goal.x}, ${goal.z}`);
});

test('in a tunnel the openings are closed against what shoots, and the place is kept', async () => {
  const c: Record<string, string> = {};
  for (let x = -4; x <= 1; x++) for (let z = -2; z <= 2; z++) for (let y = 64; y <= 67; y++) c[`${x},${y},${z}`] = 'stone';
  for (const x of [0, 1]) for (const y of [64, 65]) c[`${x},${y},0`] = 'air';
  const w = world(c, { cobblestone: 20 });
  mob(w, 7, 'blaze', 6.5, 64, 0.5);
  assert.match(await moveAway(w.ctx, { from: 'blaze', distance: 16 }), /^closed the openings/);
  assert.equal(openings(w.bot).length, 0);
  assert.ok(!w.log.some((l: string) => l.startsWith('walk')));
});

test('blocks are looked for as far on a diagonal as straight on, the nearest first, and air costs no look at its cells', () => {
  const w = world({}, {}), cells = new Map<string, number>(), stone = w.bot.registry.blocksByName.stone.defaultState, ore = w.bot.registry.blocksByName.iron_ore.defaultState;
  const put = (x: number, y: number, z: number) => cells.set(`${x},${y},${z}`, ore);
  put(130, 60, 130); put(0, 60, 150); put(20, 40, 0);
  put(150, 60, 150);   // (212 m off)
  let looks = 0;
  Object.assign(w.bot.game, { minY: 0 });
  w.bot.world.getColumn = (cx: number, cz: number) => ({ sections: Array.from({ length: 8 }, (_, i) => ({ data: (() => {
    const at = (n: number) => cells.get(`${cx * 16 + (n & 15)},${i * 16 + (n >> 8)},${cz * 16 + ((n >> 4) & 15)}`) ?? (i < 4 ? stone : 0);
    const some = [...cells.keys()].map(k => k.split(',').map(Number)).some(([x, y, z]) => x >> 4 === cx && y >> 4 === i && z >> 4 === cz);
    return some ? { palette: [stone, ore], get: at } : { value: i < 4 ? stone : 0, get: at };
  })() })) });
  w.bot.blockAt = (p: any) => { looks++; const n = cells.has(`${p.x},${p.y},${p.z}`) ? 'iron_ore' : p.y < 64 ? 'stone' : 'air', b = w.bot.registry.blocksByName[n]; return { type: b.id, name: n, position: p }; };
  searchByDistance(w.bot);
  const found = w.bot.findBlocks({ matching: w.bot.registry.blocksByName.iron_ore.id, maxDistance: 200, count: 10 });
  assert.deepEqual(found.map(String), ['(20, 40, 0)', '(0, 60, 150)', '(130, 60, 130)']);
  assert.ok(looks < 10, `${looks} cells looked at`);
  assert.equal(String(w.bot.findBlocks({ matching: (b: any) => b.name === 'iron_ore', maxDistance: 200, count: 1, useExtraInfo: (b: any) => b.position.z > 0 })[0]), '(0, 60, 150)');
});

test('on soul sand, which is lower than a full block, the cells round the player are the same as on any other ground', () => {
  for (const floor of ['netherrack', 'soul_sand']) {
    const c: Record<string, string> = { '0,63,0': floor, '1,64,0': 'stone', '1,65,0': 'stone' };
    for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) c[`${x},63,${z}`] = floor;
    assert.equal(openings(world(c, {}, [0.5, floor === 'soul_sand' ? 63.875 : 64, 0.5]).bot).length, 7, floor);
  }
});

test('with a full bag the hand changes to something else and nothing is thrown away', async () => {
  const w = world({}, {}), slots = w.bot.inventory.slots = Array(46).fill(null), item = (name: string, maxDurability?: number) => ({ name, type: w.bot.registry.itemsByName[name].id, maxDurability });
  ['iron_sword', 'iron_pickaxe', 'wheat', 'iron_axe', 'dirt'].forEach((n, i) => { slots[36 + i] = item(n, /iron/.test(n) ? 250 : undefined); });
  let slot = 2;
  Object.assign(w.bot, { heldItem: slots[38], setQuickBarSlot(i: number) { slot = i; }, unequip: async () => assert.fail('thrown away') });
  w.bot.inventory.emptySlotCount = () => 0;
  await emptyHand(w.bot);
  assert.equal(slot, 4);
});
