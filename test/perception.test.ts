import test from 'node:test';
import assert from 'node:assert/strict';
import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { routeSightings, scanBlocks } from '../src/perception/world.ts';

test('dense terrain cannot hide distant structures or double-count nearby resources', () => {
  const blocksArray = ['sand', 'coal_ore', 'chest'].map((name, id) => ({ name, id }));
  const positions = [new Vec3(1, 0, 0)];
  for (let x = 2; x < 32; x++) for (let y = 0; y < 10; y++) for (let z = 0; z < 10; z++)
    positions.push(new Vec3(x, y, z));
  positions.push(new Vec3(45, 0, 0));
  const blockAt = (p: Vec3) => blocksArray[p.x === 1 ? 1 : p.x === 45 ? 2 : 0]!;
  let calls = 0;
  const bot = {
    registry: { blocksArray }, entity: { position: new Vec3(0, 0, 0) }, blockAt,
    findBlocks({ matching, count, maxDistance }: any) {
      calls++;
      return positions.filter(p => p.norm() <= maxDistance && matching({ type: blockAt(p).id })).slice(0, count);
    },
  } as unknown as Bot;
  assert.deepEqual(scanBlocks(bot).map(g => [g.name, g.count]), [['coal_ore', 1], ['sand', 2999], ['chest', 1]]);
  assert.equal(calls, 2);
  assert.deepEqual(scanBlocks(bot, 48, n => n === 'sand').map(g => g.name), ['sand']);
  assert.equal(calls, 3);
  assert.equal(scanBlocks(bot, 4).length, 2);
  assert.equal(calls, 4);
});

test('route reports intermediate coordinates once and omits endpoint sightings', () => {
  const position = new Vec3(0, 64, 0);
  let scans = 0;
  const bot = {
    registry: { blocksArray: [{ id: 1, name: 'chest' }] }, entity: { position },
    findBlocks() { scans++; return [new Vec3(60, 64, 2)]; },
    blockAt: () => ({ name: 'chest' }),
  } as unknown as Bot;
  const route = routeSightings(bot, new Set());
  position.x = 15;
  route.sample();
  assert.equal(scans, 0);
  position.x = 60;
  route.sample();
  position.x = 70;
  route.sample();
  assert.equal(scans, 1);
  assert.equal(route.passed(scanBlocks(bot)), '');
  position.x = 140;
  assert.equal(route.passed([]), 'chest (60,64,2)');
});

test('tracked drops aggregate by item and report the closest valid stack', async () => {
  const { droppedItems } = await import('../src/perception/observe.ts');
  const drop = (x: number, count: number) => ({
    name: 'item', position: new Vec3(x, 64, 0), getDroppedItem: () => ({ name: 'iron_ingot', count }),
  });
  const bot = {
    entity: { position: new Vec3(0, 64, 0) },
    entities: [drop(52, 2), drop(13, 5), drop(70, 4), { ...drop(1, 8), isValid: false },
      { name: 'item', position: new Vec3(20, 64, 0), getDroppedItem: () => null }],
  } as unknown as Bot;
  assert.equal(droppedItems(bot), 'iron_ingot×7 nearest 13m (13,64,0); unknown stack×1 nearest 20m (20,64,0)');
});

test('daylight estimates distinguish morning, midday and the final seconds before dusk', async () => {
  const { timePhase } = await import('../src/perception/world.ts');
  const show = (timeOfDay: number) => timePhase({ time: { timeOfDay } } as Bot);
  assert.match(show(2400), /morning.*80%.*480 s/);
  assert.match(show(6000), /midday.*50%.*300 s/);
  assert.match(show(11999), /late afternoon.*1 s/);
  assert.match(show(12000), /^dusk/);
});

test('exploration remembers passing animals without treating old positions as current', () => {
  const position = new Vec3(0, 64, 0);
  const cow = { name: 'cow', type: 'animal', position: new Vec3(15, 64, 5) };
  const bot = {
    entity: { position }, entities: [cow, { name: 'salmon', type: 'mob', kind: 'Passive mobs', position: new Vec3(22, 60, 0) },
      { name: 'player', type: 'player', position: cow.position }, { name: 'zombie', type: 'hostile', position: cow.position }],
  } as unknown as Bot;
  const route = routeSightings(bot, new Set());
  position.x = 12;
  route.sample();
  assert.equal(route.passed([]), '');
  cow.position.x = 20;
  position.x = 24;
  route.sample();
  position.x = 80;
  cow.position.x = 30;
  assert.equal(route.passed([]), 'last seen (may have moved): cow (20,64,5), salmon (22,60,0)');
});

