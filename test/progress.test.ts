import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { RouteProgress } from '../src/actions/progress.ts';

const start = new Vec3(0, 64, 0);

test('pacing and repeated jumps stop counting as progress', () => {
  const route = new RouteProgress(start, 0);
  for (let t = 1; t <= 7; t++) {
    const pos = t % 2 ? start.offset(2, 1, 0) : start;
    assert.equal(route.stalled(pos, t * 1000, 6000, false), t === 7);
  }
});

test('new terrain counts on detours and vertical climbs', () => {
  const route = new RouteProgress(start, 0);
  for (let t = 1; t <= 20; t++) {
    assert.equal(route.stalled(start.offset(-Math.min(10, t), Math.max(0, t - 10), 0), t * 5000, 6000, false), false);
  }
});

test('mining extends the wait but cannot block recovery forever', () => {
  const route = new RouteProgress(start, 0);
  assert.equal(route.stalled(start, 29000, 6000, true), false);
  assert.equal(route.stalled(start, 35000, 6000, true), true);
});

test('replanning penalizes a nearby climb without relaxing existing restrictions', async () => {
  const { recoveryMovements } = await import('../src/actions/movement.ts');
  const original = {
    allowParkour: true,
    canDig: false,
    getNeighbors(node: Vec3) {
      return [Object.assign(node.offset(1, 1, 0), { cost: 2 }), Object.assign(node.offset(0, 0, 1), { cost: 1 })];
    },
  };
  const retry = recoveryMovements(original as unknown as import('mineflayer-pathfinder').Movements, [start]);
  type Move = Parameters<typeof retry.getNeighbors>[0];
  assert.equal(retry.canDig, false);
  assert.equal(retry.allowParkour, false);
  assert.equal(original.allowParkour, true);
  assert.deepEqual(retry.getNeighbors(start as unknown as Move).map(m => m.cost), [27, 1]);
  assert.deepEqual(retry.getNeighbors(start.offset(8, 0, 0) as unknown as Move).map(m => m.cost), [2, 1]);
  assert.deepEqual(original.getNeighbors(start).map(m => m.cost), [2, 1]);
});

test('surface routes keep protection settings and avoid tall pillars and risky drops', async () => {
  const { ascentMovements } = await import('../src/actions/movement.ts');
  const original = { canDig: false, maxDropDown: 2, allow1by1towers: true, allowParkour: true,
    getNeighbors() { return [44, 47, 51].map(y => ({ y })); },
  };
  const climb = ascentMovements(original as unknown as import('mineflayer-pathfinder').Movements, 50);
  assert.deepEqual(climb.getNeighbors({} as Parameters<typeof climb.getNeighbors>[0]).map(n => n.y), [47, 51]);
  assert.equal(original.getNeighbors().length, 3);
  assert.equal(climb.canDig, false);
  assert.equal(climb.maxDropDown, 2);
  assert.equal(climb.allow1by1towers, false);
  assert.equal(climb.allowParkour, false);
  assert.equal(climb.infiniteLiquidDropdownDistance, false);
  assert.equal(original.allow1by1towers, true);
});

test('arrival requires dry ground, sky light and room to stand', async () => {
  const { openGround } = await import('../src/actions/movement.ts');
  const feet = { name: 'air', boundingBox: 'empty' };
  const head = { ...feet, skyLight: 15 };
  const floor = { name: 'stone', boundingBox: 'block' };
  const bot = {
    entity: { position: start, onGround: true },
    blockAt: (p: Vec3) => p.y > start.y ? head : p.y < start.y ? floor : feet,
  } as unknown as import('mineflayer').Bot;
  assert.ok(openGround(bot));
  feet.name = 'water';
  assert.equal(openGround(bot), false);
  feet.name = 'air';
  head.skyLight = 0;
  assert.equal(openGround(bot), false);
  head.skyLight = 15;
  floor.name = 'magma_block';
  assert.equal(openGround(bot), false);
});

test('alternate exits avoid water and unloaded terrain', async () => {
  const { daylightExits } = await import('../src/actions/movement.ts');
  const bot = {
    entity: { position: start },
    blockAt(p: Vec3) {
      if (p.z !== start.z || (p.x !== start.x && p.x !== start.x + 4)) return null;
      if (p.y === start.y + 4) return { name: 'stone', boundingBox: 'block', skyLight: 0 };
      const water = p.x === start.x && p.y === start.y + 5;
      return { name: water ? 'water' : 'air', boundingBox: 'empty', skyLight: p.y > start.y + 4 ? 15 : 0 };
    },
  } as unknown as import('mineflayer').Bot;
  assert.deepEqual(daylightExits(bot), [start.offset(4, 5, 0)]);
});

test('tracking allows standing near a target but bounds unproductive movement', async () => {
  const { ApproachProgress } = await import('../src/actions/progress.ts');
  const tracker = new ApproachProgress();
  assert.equal(tracker.stalled(1, 2, 0), false);
  assert.equal(tracker.stalled(1, 2, 40000), false);
  assert.equal(tracker.stalled(12, 2, 50000), false);
  assert.equal(tracker.stalled(9, 2, 64000), false);
  assert.equal(tracker.stalled(10, 2, 80000), false);
  assert.equal(tracker.stalled(9, 2, 84000), true);
});

test('loose roofs require reachable daylight, dig permission and dry surroundings', async () => {
  const { looseRoof } = await import('../src/actions/movement.ts');
  let water = false, sky = true;
  const bot = {
    blockAt(p: Vec3) {
      const dy = p.y - start.y;
      const name = water && p.x !== start.x ? 'water' : dy < 2 ? 'stone' : dy < 6 ? 'sand' : 'air';
      return { name, type: name === 'sand' ? 2 : 1, getProperties: () => ({}),
        skyLight: sky && dy >= 6 ? 15 : 0, boundingBox: name === 'air' ? 'empty' : 'block' };
    },
  } as unknown as import('mineflayer').Bot;
  const moves = { canDig: true, blocksCantBreak: new Set<number>() } as import('mineflayer-pathfinder').Movements;
  assert.equal(looseRoof(bot, start, moves), 6);
  water = true;
  assert.equal(looseRoof(bot, start, moves), 0);
  water = false; sky = false;
  assert.equal(looseRoof(bot, start, moves), 0);
  sky = true; moves.canDig = false;
  assert.equal(looseRoof(bot, start, moves), 0);
  moves.canDig = true; moves.blocksCantBreak.add(2);
  assert.equal(looseRoof(bot, start, moves), 0);
});

test('repeated attempts at the same water obstacle stop after one swim to shore', async () => {
  const { EventEmitter } = await import('node:events');
  const { gotoGoal } = await import('../src/actions/movement.ts');
  const entity = { position: start.clone(), onGround: false, isInWater: true };
  let tries = 0;
  const bot = Object.assign(new EventEmitter(), {
    entity, blockAt(p: Vec3) {
      return p.y === 63 && p.x === 2 ? { name: 'stone', boundingBox: 'block' }
        : { name: 'air', getProperties: () => ({}) };
    },
    pathfinder: {
      movements: {},
      async goto() {
        tries++;
        entity.isInWater = true;
        entity.onGround = false;
        throw new Error('no path');
      },
    },
    async lookAt() { entity.isInWater = false; entity.onGround = true; },
    setControlState() {}, clearControlStates() {},
  });
  const ctx = { bot, signal: new AbortController().signal, check() {}, progress() {} };
  await assert.rejects(gotoGoal(ctx as unknown as import('../src/actions/runtime.ts').ActionContext, {}),
    (e: any) => e.code === 'NO_PATH' && /same water obstacle/.test(e.hint));
  assert.equal(tries, 2);
  assert.equal(bot.listenerCount('physicsTick'), 0);
});
