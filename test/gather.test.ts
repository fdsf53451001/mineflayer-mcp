import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { ACTION_TOOLS } from '../src/tools.ts';
import { pickupNear } from '../src/actions/gather.ts';
import type { ActionContext } from '../src/actions/runtime.ts';

function context() {
  const controller = new AbortController();
  const bot = Object.assign(new EventEmitter(), {
    entity: { position: new Vec3(0, 64, 0) },
    entities: { 1: { name: 'item', position: new Vec3(2, 64, 0) } },
    inventory: { items: () => [{ name: 'oak_planks', count: 2 }], slots: [], emptySlotCount: () => 10 },
    blockAt: () => null,
    registry: {
      blocksByName: { oak_log: { id: 1, drops: [] } },
      itemsByName: { oak_planks: { id: 2 }, stick: { id: 3 } },
      items: { 2: { name: 'oak_planks' } },
    },
    recipesAll: (id: number) => id === 3 ? [{ delta: [{ id: 2, count: -2 }, { id: 3, count: 4 }] }] : [],
    findBlocks: () => [],
    pathfinder: { movements: {}, setMovements(_m: unknown) {}, goto: () => new Promise(() => {}), stop() {}, setGoal(_goal: unknown) {} },
  });
  const ctx = { bot, signal: controller.signal, check() { controller.signal.throwIfAborted(); } } as unknown as ActionContext;
  return { bot, controller, ctx };
}

test('recipe stop is opt-in and uses existing ingredients without changing exact gathering', async () => {
  const { ctx } = context();
  const args = { block: 'oak_log', count: 6, max_distance: 3 };
  assert.match(await ACTION_TOOLS.collect.run(ctx, { ...args, until_craftable: 'stick' }), /materials ready for stick/);
  await assert.rejects(ACTION_TOOLS.collect.run(ctx, args), /no available oak_log/);
});

test('pickup deadline stops pending movement without aborting its parent', { timeout: 2000 }, async () => {
  const { ctx, bot } = context();
  let stopped = false;
  bot.pathfinder.setGoal = goal => { stopped = goal === null; };
  assert.equal(await pickupNear(ctx, bot.entity.position, 6, 450), 0);
  assert.ok(stopped);
  assert.equal(bot.listenerCount('physicsTick'), 0);
  ctx.check();
});

test('pickup propagates a parent cancellation immediately', async () => {
  const { ctx, bot, controller } = context();
  const result = pickupNear(ctx, bot.entity.position);
  controller.abort(new Error('new instruction'));
  await assert.rejects(result, /new instruction/);
});

test('an open container supplies live player slots without including its contents', async () => {
  const { inventoryCounts, freeSlots } = await import('../src/perception/world.ts');
  const { bot, ctx } = context();
  Object.assign(bot.inventory.slots, { 45: { name: 'torch', count: 3 } });
  Object.assign(bot, { currentWindow: {
    items: () => [{ name: 'iron_ingot', count: 4 }],
    containerItems: () => [{ name: 'raw_iron', count: 4 }],
    emptySlotCount: () => 35,
  } });
  assert.deepEqual(Object.fromEntries(inventoryCounts(ctx.bot)), { iron_ingot: 4, torch: 3 });
  assert.equal(freeSlots(ctx.bot), 35);
  Object.assign(bot, { currentWindow: null });
  assert.deepEqual(Object.fromEntries(inventoryCounts(ctx.bot)), { oak_planks: 2, torch: 3 });
});

test('a distant navigation failure defers nearby targets only while the approach is still distant', async () => {
  const { sameFailedApproach } = await import('../src/actions/gather.ts');
  const here = new Vec3(0, 64, 0);
  const target = new Vec3(14, 41, 23);
  const next = target.offset(2, 0, 0);
  assert.equal(sameFailedApproach(here, next, [target]), true);
  assert.equal(sameFailedApproach(here, next.offset(12, 0, 0), [target]), false);
  assert.equal(sameFailedApproach(target.offset(0, 5, 0), next, [target]), false);
  assert.equal(sameFailedApproach(here, next, []), false);
});

test('target ranking prefers wading to a deep dive without excluding submerged resources', async () => {
  const { submersionCost } = await import('../src/actions/gather.ts');
  const bot = { blockAt: (p: Vec3) => ({ name: p.y >= 63 ? 'air' : p.y === 60 ? 'seagrass' : 'water' }) };
  const score = (y: number) => submersionCost(bot as unknown as import('mineflayer').Bot, new Vec3(0, y, 0));
  assert.equal(score(64), 0);
  assert.equal(score(61), 0);
  assert.ok(score(57) > score(60));
  assert.ok(Number.isFinite(score(57)));
});

test('block look goal measures from eye height and still requires an unobstructed face', async () => {
  const { goals } = await import('../src/actions/movement.ts');
  const feet = new Vec3(2, 66, 3);
  const target = feet.offset(0, 5, 0);
  let hit = target;
  const world = { raycast: () => ({ position: hit }) };
  const goal = new goals.GoalLookAtBlock(target, world, { reach: 4 });
  assert.equal(goal.isEnd(feet), true);
  assert.equal(goal.isEnd(feet.offset(0, -1, 0)), false);
  hit = target.offset(0, -1, 0);
  assert.equal(goal.isEnd(feet), false);
});
