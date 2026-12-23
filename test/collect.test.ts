import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import type { Bot } from 'mineflayer';
import { collect, pickupNear, GoalAnyBlock } from '../src/actions/gather.ts';
import type { ActionContext } from '../src/actions/runtime.ts';

// A small world of blocks and drops. Walks are done at once: the player is put where the goal ends, or `walk` decides.
const PICK = 100, RAW = 101;
const KINDS: Record<string, any> = {
  air: { type: 0, boundingBox: 'empty' }, water: { type: 1, boundingBox: 'empty' }, stone: { type: 2, harvestTools: { [PICK]: true }, hardness: 1.5 },
  iron_ore: { type: 3, harvestTools: { [PICK]: true }, hardness: 3 }, sand: { type: 4, hardness: 0.5 }, crafting_table: { type: 5 },
};
function place(cells: Record<string, string>, picks = 1) {
  const map = new Map(Object.entries(cells)), items: any[] = [];
  const said: string[] = [];
  const give = (name: string, type: number, count = 1) => { const i = items.find(i => i.name === name); if (i) i.count += count; else items.push({ name, type, count }); };
  if (picks) give('stone_pickaxe', PICK);
  let id = 1;
  const blockAt = (p: Vec3) => { const v = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)), name = map.get(`${v.x},${v.y},${v.z}`) ?? 'air'; return { name, position: v, boundingBox: 'block', getProperties: () => ({}), ...KINDS[name] }; };
  const raycast = (from: Vec3, dir: Vec3, range: number) => {
    for (let d = 0, own = from.floored(); d <= range; d += 0.02) { const p = from.plus(dir.scaled(d)).floored(); if (!p.equals(own) && blockAt(p).boundingBox === 'block') return { position: p }; if (p.equals(own) && blockAt(p).boundingBox === 'block') return { position: p }; }
    return null;
  };
  const bot: any = Object.assign(new EventEmitter(), {
    entity: { position: new Vec3(0.5, 64, 0.5), onGround: true }, entities: {} as Record<number, any>, game: { dimension: 'overworld' }, heldItem: null, username: 'test-collect',
    registry: {
      blocksByName: Object.fromEntries(Object.entries(KINDS).map(([name, k]) => [name, { id: k.type, name, ...k, drops: name === 'iron_ore' ? [RAW] : [] }])),
      itemsByName: { stone_pickaxe: { id: PICK }, raw_iron: { id: RAW } }, items: { [PICK]: { id: PICK, name: 'stone_pickaxe' }, [RAW]: { id: RAW, name: 'raw_iron' } }, entitiesByName: {}, blocksArray: [],
    },
    inventory: { items: () => items, slots: [], emptySlotCount: () => 20 }, recipesAll: () => [], findBlock: () => null,
    blockAt, world: { raycast }, canSeeBlock: (b: any) => { const eye = bot.entity.position.offset(0, 1.62, 0), v = b.position.offset(0.5, 0.5, 0.5).minus(eye), n = v.norm(); return !!raycast(eye, v.scaled(1 / n), n)?.position.equals(b.position); },
    findBlocks: ({ matching, maxDistance, useExtraInfo }: any) => [...map].map(([k, n]) => ({ n, p: new Vec3(...(k.split(',').map(Number) as [number, number, number])) }))
      .filter(({ n, p }) => [matching].flat().includes(KINDS[n].type) && p.distanceTo(bot.entity.position) <= maxDistance && (!useExtraInfo || useExtraInfo(blockAt(p)))).map(x => x.p),
    equip: async (i: any) => { bot.heldItem = i; }, unequip: async () => {}, digTime: () => 1, stopDigging() {}, clearControlStates() {}, setControlState() {}, waitForTicks: async () => {}, lookAt: async () => {}, look: async () => {},
    dropAt: (p: Vec3) => p.offset(0.5, 0, 0.5), beforeDig: () => {},
    dig: async (b: any) => {
      bot.beforeDig(b);
      map.delete(`${b.position.x},${b.position.y},${b.position.z}`);
      if (b.name === 'iron_ore') { const e = { id: id++, name: 'item', position: bot.dropAt(b.position), getDroppedItem: () => ({ name: 'raw_iron', count: 1 }) }; bot.entities[e.id] = e; }
    },
    pathfinder: {
      movements: {}, goal: null, mining: false, setMovements(m: any) { this.movements = m; }, stop() {}, setGoal(g: any) { this.goal = g; }, isMining() { return this.mining; },
      walk: null as null | ((goal: any) => Promise<void>),
      async goto(goal: any) {
        if (this.walk) await this.walk(goal);
        const at = bot.entity.position.floored();
        if (goal.isEnd(at)) return;
        for (let r = 1; r < 12; r++) for (let x = -r; x <= r; x++) for (let y = -r; y <= r; y++) for (let z = -r; z <= r; z++) {
          const p = at.offset(x, y, z);
          if (blockAt(p).boundingBox === 'empty' && blockAt(p.offset(0, 1, 0)).boundingBox === 'empty' && goal.isEnd(p)) { bot.entity.position = p.offset(0.5, 0, 0.5); return; }
        }
        throw Object.assign(new Error('No path to the goal!'), { name: 'NoPath' });
      },
    },
  });
  // what lies beside the player comes to it
  const timer = setInterval(() => {
    for (const e of Object.values(bot.entities) as any[]) {
      const d = e.position.minus(bot.entity.position);
      if (Math.abs(d.x) < 1.4 && Math.abs(d.z) < 1.4 && d.y > -0.7 && d.y < 2.3) { delete bot.entities[e.id]; bot.emit('playerCollect', bot.entity, e); give('raw_iron', RAW); }
    }
  }, 20);
  timer.unref();
  const signal = new AbortController().signal;
  const ctx = { bot, signal, check() {}, progress: (t: string) => { said.push(t); } } as unknown as ActionContext;
  return { bot, ctx, map, items, said };
}
const floor = Object.fromEntries([...Array(13 * 13).keys()].map(i => [`${i % 13 - 6},63,${Math.floor(i / 13) - 6}`, 'stone']));

test('a block inside rock is reached where it borders the cells the player will have dug', () => {
  const rock = Object.fromEntries([...Array(125).keys()].map(i => [`${i % 5},${60 + Math.floor(i / 5) % 5},${Math.floor(i / 25)}`, 'stone']));
  const { bot } = place({ ...rock, '2,62,2': 'iron_ore' });
  const goal = new GoalAnyBlock(bot as unknown as Bot, [new Vec3(2, 62, 2)]);
  for (const [x, y, z] of [[1, 62, 2], [1, 61, 2], [2, 63, 2], [2, 60, 2]]) assert.equal(goal.isEnd(new Vec3(x, y, z)), true, `${x},${y},${z}`);
  for (const [x, y, z] of [[1, 60, 2], [0, 62, 2], [1, 62, 1]]) assert.equal(goal.isEnd(new Vec3(x, y, z)), false, `${x},${y},${z}`);
});

test('the walk to a block is over when the block is broken on the way', () => {
  const { bot, map } = place({ ...floor, '5,64,0': 'iron_ore' });
  const goal = new GoalAnyBlock(bot as unknown as Bot, [new Vec3(5, 64, 0)]);
  assert.equal(goal.hasChanged(), false);
  assert.equal(goal.isEnd(new Vec3(-5, 64, 5)), false);
  map.delete('5,64,0');
  assert.equal(goal.hasChanged(), true);
  assert.equal(goal.isEnd(new Vec3(-5, 64, 5)), true);
});

test('a dig from deep water is no end while a dry one will do', () => {
  const pool = Object.fromEntries([...Array(9).keys()].flatMap(i => [61, 62, 63].map(y => [`${i % 3},${y},${Math.floor(i / 3)}`, 'water'])));
  const { bot } = place({ ...pool, '3,64,1': 'sand' });
  const at = new Vec3(1, 63, 1), target = [new Vec3(3, 64, 1)];
  assert.equal(new GoalAnyBlock(bot as unknown as Bot, target, false).isEnd(at), false);
  assert.equal(new GoalAnyBlock(bot as unknown as Bot, target, true).isEnd(at), true);
});

test('what lies within a block of the body is waited for, not walked to', async () => {
  const { bot, ctx } = place(floor);
  bot.entities[7] = { id: 7, name: 'item', position: new Vec3(1.7, 66, 0.5), getDroppedItem: () => ({ name: 'raw_iron', count: 1 }) };   // (falling: it comes to rest on the floor)
  let walks = 0; bot.pathfinder.walk = async () => { walks++; };
  assert.equal(await pickupNear(ctx, bot.entity.position), 1);
  assert.equal(walks, 0);
});

test('ore the walk itself digs counts as mined, and the status tells how far the order is', async () => {
  const { bot, ctx, said } = place({ ...floor, '5,64,0': 'iron_ore', '5,65,0': 'iron_ore', '-5,64,0': 'iron_ore' });
  bot.pathfinder.walk = async () => {
    if (!bot.blockAt(new Vec3(5, 65, 0)).harvestTools) return;
    bot.pathfinder.mining = true; await bot.dig(bot.blockAt(new Vec3(5, 65, 0))); bot.pathfinder.mining = false;
  };
  const text = await collect(ctx, { block: 'iron_ore', count: 3, max_distance: 12 });
  assert.match(text, /^collected 3\/3 iron_ore \(mined 3 blocks; inventory raw_iron \+3\)$/);
  assert.ok(said.every(t => /^iron_ore: \d+\/3 collected, /.test(t)), said.join('\n'));
});

test('drops out of reach are named with their place', async () => {
  const { bot, ctx } = place({ ...floor, '3,64,0': 'iron_ore' });
  bot.dropAt = () => new Vec3(3.5, 58, 3.5);   // (through a hole in the floor)
  const text = await collect(ctx, { block: 'iron_ore', count: 1, max_distance: 12 });
  assert.match(text, /^collected 0\/1 iron_ore \(mined 1 blocks; inventory nothing\); still on the ground: 1 raw_iron at \(3,\d+,3\); stopped early: no more found in range$/);
});

test('a pickaxe that wears out ends the order with what there is and what is missing for another', async () => {
  const { bot, ctx, items } = place({ ...floor, '3,64,0': 'iron_ore', '-3,64,0': 'iron_ore' });
  bot.beforeDig = () => { const i = items.findIndex(i => i.name === 'stone_pickaxe'); if (i >= 0) items.splice(i, 1); };
  const text = await collect(ctx, { block: 'iron_ore', count: 2, max_distance: 12 });
  assert.match(text, /^collected 1\/2 iron_ore .*; stopped early: cannot harvest iron_ore: needs stone_pickaxe, and for a stone_pickaxe there is missing 1 stone_pickaxe$/);
  await assert.rejects(collect(ctx, { block: 'iron_ore', count: 1, max_distance: 12 }), (e: any) => e.code === 'MISSING_TOOL' && /needs stone_pickaxe/.test(e.message));
});

test('when nothing can be reached from one place, the place is named and not one target after the other', { timeout: 10_000 }, async () => {
  const far = Object.fromEntries([...Array(8).keys()].map(i => [`${i % 2 ? 9 : -9},64,${i * 3 - 12}`, 'iron_ore']));
  const { bot, ctx } = place({ ...floor, ...far });
  let walks = 0;
  bot.pathfinder.walk = async () => { walks++; throw Object.assign(new Error('No path to the goal!'), { name: 'NoPath' }); };
  await assert.rejects(collect(ctx, { block: 'iron_ore', count: 8, max_distance: 24 }), (e: any) => /held at \(0,64,0\)/.test(e.message) && e.code === 'STUCK' && /dig/i.test(e.hint));
  assert.ok(walks <= 6, `${walks} walks`);
});

test('what failed from a place that held the player is a target again once it is out', { timeout: 10_000 }, async () => {
  const { bot, ctx } = place({ ...floor, '5,64,0': 'iron_ore', '5,64,3': 'iron_ore' });
  bot.pathfinder.walk = async (goal: any) => {
    if (goal instanceof GoalAnyBlock && Math.abs(bot.entity.position.x) < 2) throw Object.assign(new Error('No path to the goal!'), { name: 'NoPath' });
  };
  assert.match(await collect(ctx, { block: 'iron_ore', count: 2, max_distance: 12 }), /^collected 2\/2 iron_ore/);
});

test('collect digs a drop free, pickup does not', async () => {
  for (const digs of [false, true]) {
    const { bot, ctx } = place(floor);
    bot.entities[7] = { id: 7, name: 'item', position: new Vec3(5.5, 64, 0.5), getDroppedItem: () => ({ name: 'raw_iron', count: 1 }) };
    bot.pathfinder.walk = async () => { if (!bot.pathfinder.movements.canDig) throw Object.assign(new Error('No path to the goal!'), { name: 'NoPath' }); };
    const left = new Set<number>();
    assert.equal(await pickupNear(ctx, bot.entity.position, 10, 4000, undefined, left, digs), digs ? 1 : 0);
    assert.equal(left.has(7), !digs);
  }
});

test('a block the server puts back does not count as mined', async () => {
  const { bot, ctx } = place({ ...floor, '2,64,0': 'iron_ore' });
  const dig = bot.dig;
  let refused = 0;
  bot.dig = async (b: any) => { if (refused++) return dig(b); };
  assert.match(await collect(ctx, { block: 'iron_ore', count: 1, max_distance: 12 }), /^collected 1\/1 iron_ore \(mined 1 blocks; inventory raw_iron \+1\)$/);
  assert.equal(refused, 2);
});

test('a few that cannot be reached do not keep the player from the ones further off', { timeout: 10_000 }, async () => {
  const near = Object.fromEntries([...Array(5).keys()].map(i => [`9,64,${i - 3}`, 'iron_ore']));
  const { bot, ctx } = place({ ...floor, ...near, '-20,64,0': 'iron_ore' });
  bot.pathfinder.goto = async (goal: any) => {
    if (!(goal instanceof GoalAnyBlock)) { bot.entity.position = bot.entity.position.offset(-4, 0, 0); return; }   // (out of the place)
    const by = new Vec3(-19, 64, 0);
    if (!goal.isEnd(by)) throw Object.assign(new Error('No path to the goal!'), { name: 'NoPath' });
    bot.entity.position = by.offset(0.5, 0, 0.5);
  };
  assert.match(await collect(ctx, { block: 'iron_ore', count: 1, max_distance: 40 }), /^collected 1\/1 iron_ore/);
});

test('an order that is filled without a block broken by the player is no failure', async () => {
  const { bot, ctx, items } = place({ ...floor, '5,64,0': 'iron_ore' });
  bot.pathfinder.walk = async () => { items.push({ name: 'raw_iron', type: RAW, count: 1 }); bot.entity.position = new Vec3(3.5, 64, 0.5); };
  bot.dig = async () => { throw new Error('Digging aborted'); };
  assert.match(await collect(ctx, { block: 'iron_ore', count: 1, max_distance: 12 }), /^collected 1\/1 iron_ore/);
});
