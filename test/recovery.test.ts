import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import type { Bot } from 'mineflayer';
import { entityDirection } from '../src/perception/observe.ts';
import { repeatedFailure } from '../src/actions/runtime.ts';

test('nearby entities report elevation and obstructed sight without claiming no path', () => {
  const bot = {
    entity: { position: new Vec3(0, 50, 0) },
    world: { raycast: (_: Vec3, direction: Vec3) => direction.y > 0 ? {} : null },
  } as unknown as Bot;
  const target = (x: number, y: number) => ({ position: new Vec3(x, y, 0), height: 1 }) as Bot['entity'];
  assert.equal(entityDirection(bot, target(0, 57)), '7m above (line of sight blocked)');
  assert.equal(entityDirection(bot, target(4, 46)), 'E 4m below');
  assert.equal(entityDirection(bot, target(0, 46)), '4m below');
  assert.equal(entityDirection(bot, target(4, 50)), 'E');
});

test('retry warning survives changing status and interleaved actions but clears on success', () => {
  const failed = { key: 'A', code: 'STUCK' as const, result: '8m away' };
  const other = { ...failed, key: 'B' };
  const attempts = [failed, other, { ...failed, result: '12m away' }];
  assert.equal(repeatedFailure(attempts, 'A', 'STUCK'), 2);
  assert.equal(repeatedFailure(attempts, 'A', 'NO_PATH'), 0);
  assert.equal(repeatedFailure([...attempts, { key: 'A', result: 'OK' }], 'A', 'STUCK'), 0);
  assert.equal(repeatedFailure([...attempts, ...Array(6).fill(other)], 'A', 'STUCK'), 0);
  assert.equal(repeatedFailure(attempts, 'A', 'INTERRUPTED'), 0);
});

test('digging advice requires two distinct blocks and a feasible replacement, then allows manual retry', async () => {
  const { watchDigging } = await import('../src/actions/movement.ts');
  const block = { name: 'stone', harvestTools: { 1: true, 2: true }, position: new Vec3(0, 52, 0) };
  const items: { type: number }[] = [{ type: 1 }];
  const bot = {
    targetDigBlock: block, inventory: { items: () => items },
    registry: { items: { 1: { name: 'diamond_pickaxe' }, 2: { name: 'stone_pickaxe' } } },
  } as unknown as Bot;
  const check = watchDigging(bot, () => true);
  assert.equal(check(), undefined);
  items.pop();
  block.position.x++;
  assert.equal(check(), undefined);
  assert.equal(check(), undefined);
  block.position.x++;
  const issue = check();
  assert.equal(issue?.code, 'MISSING_TOOL');
  assert.match(issue?.hint ?? '', /stone_pickaxe/);
  const retry = watchDigging(bot, () => true);
  assert.equal(retry(), undefined);
  block.position.x++;
  assert.equal(retry(), undefined);
  const noMaterials = watchDigging({ ...bot } as Bot, () => false);
  assert.equal(noMaterials(), undefined);
  block.position.x++;
  assert.equal(noMaterials(), undefined);
});

test('a solid roof overrides full sky light and doorway suggestions require both blocks to be ours', async () => {
  const { openGround } = await import('../src/actions/movement.ts');
  const { enclosureHint } = await import('../src/perception/room.ts');
  const { builtBlocks } = await import('../src/body/body.ts');
  let roof = true;
  const bot = {
    username: 'test-enclosure',
    entity: { position: new Vec3(0, 64, 0), onGround: true },
    blockAt(p: Vec3) {
      const wall = Math.abs(p.x) + Math.abs(p.z) === 1;
      return p.y < 64 || wall || (roof && p.y === 66)
        ? { name: 'stone', boundingBox: 'block' }
        : { name: 'air', boundingBox: 'empty', skyLight: 15 };
    },
  } as unknown as Bot;
  assert.equal(openGround(bot), false);
  roof = false;
  assert.equal(openGround(bot), false, 'an open roof alone does not give a walkable exit');
  const built = builtBlocks(bot);
  built.set('1,64,0', 'stone');
  assert.doesNotMatch(enclosureHint(bot)!, /dig/);
  built.set('1,65,0', 'stone');
  assert.match(enclosureHint(bot)!, /from \(1,64,0\) to \(1,65,0\)/);
  built.clear();
});

test('saved health at login or respawn is a baseline, actual damage is still told', async () => {
  const { EventEmitter } = await import('node:events');
  const { watchVitals } = await import('../src/body/body.ts');
  const { EventBus } = await import('../src/body/events.ts');
  const bus = new EventBus();
  const bot = Object.assign(new EventEmitter(), {
    health: undefined as number | undefined, food: 13, entity: {}, entities: {}, oxygenLevel: 20,
  });
  watchVitals(bot as unknown as Bot, bus, () => 0);
  bot.health = 5.54;
  bot.emit('health');
  assert.equal(bus.pending(), 0);
  bot.health = 4.54;
  bot.emit('health');
  assert.match(bus.drain()[0], /took 1 damage/);
  bot.emit('death');
  bot.health = 3;
  bot.emit('health');
  assert.equal(bus.pending(), 0);
});

test('built blocks and nearby changes do not leak across dimensions at identical coordinates', async () => {
  const { builtBlocks, isBuilt, noteChange, worldChanges } = await import('../src/body/body.ts');
  const game = { dimension: 'overworld' };
  const bot = { username: 'test-dim', game, blockAt: () => ({ name: 'stone' }) } as unknown as Bot;
  const p = new Vec3(3, 64, 1);
  builtBlocks(bot).set('3,64,1', 'stone');
  noteChange(bot, { by: 'me', kind: 'placed', name: 'stone', x: 3, y: 64, z: 1 });
  assert.equal(isBuilt(bot, p), true);
  game.dimension = 'the_nether';
  assert.equal(isBuilt(bot, p), false);
  assert.equal(worldChanges(bot).length, 0);
  game.dimension = 'overworld';
  assert.equal(worldChanges(bot).length, 1);
  builtBlocks(bot).clear();
});

test('low air emits once per dive and reasserts buoyancy after action cleanup', async () => {
  const { EventEmitter } = await import('node:events');
  const { watchBreathing } = await import('../src/body/body.ts');
  const { EventBus } = await import('../src/body/events.ts');
  const events = new EventBus();
  let jump = false;
  const bot = Object.assign(new EventEmitter(), {
    entity: { isInWater: true }, health: 15, oxygenLevel: 9,
    getControlState: () => jump, setControlState: (_: string, value: boolean) => { jump = value; },
  });
  watchBreathing(bot as unknown as Bot, events);
  for (const air of [9, 9, 8, 5, 1, 0, 5]) {
    jump = false;
    bot.oxygenLevel = air;
    bot.emit('breath');
    bot.emit('physicsTick');
    assert.ok(jump);
  }
  assert.equal(events.pending(), 1);
  bot.oxygenLevel = 20;
  bot.emit('breath');
  assert.equal(jump, false);
  bot.oxygenLevel = 8;
  bot.emit('breath');
  assert.equal(events.pending(), 2);
  bot.emit('death');
  bot.emit('physicsTick');
  assert.equal(jump, false);
});

test('a falling roof is rejected before starting a structure', async () => {
  const { build } = await import('../src/actions/build.ts');
  const bot = {
    registry: { itemsByName: { sand: {} }, blocksByName: { sand: {} } },
    blockAt: (p: Vec3) => ({ name: p.y < 64 ? 'stone' : 'air' }),
  };
  const ctx = { bot } as unknown as import('../src/actions/runtime.ts').ActionContext;
  await assert.rejects(build(ctx, { shape: 'shelter', item: 'sand',
    from: new Vec3(-1, 64, -1), to: new Vec3(1, 66, 1) }), /would fall at \(0,66,0\)/);
});

test('a nearby mob generates another warning when it becomes urgent', async () => {
  const { threatLevel } = await import('../src/body/body.ts');
  let level = 0;
  const changes: number[] = [];
  for (const distance of [11, 8, 7, 6, 4, 7, 4, 13, 5]) {
    const next = threatLevel(level, distance);
    if (next > level) changes.push(next);
    level = next;
  }
  assert.deepEqual(changes, [1, 2, 2]);
});

test('swimmers can identify dry banks outside the daylight exit radius', async () => {
  const { nearestBank } = await import('../src/actions/movement.ts');
  const bot = {
    entity: { position: new Vec3(0, 61, 0) },
    blockAt(p: Vec3) {
      if (p.x < 0) return null;
      if (p.y <= 54 || (p.y === 63 && p.x >= 36))
        return { name: 'sand', boundingBox: 'block', skyLight: 15 };
      if (p.y === 63 && p.x === 20) return { name: 'magma_block', boundingBox: 'block', skyLight: 15 };
      return { name: p.y < 63 ? 'water' : 'air', boundingBox: 'empty', skyLight: 15 };
    },
  } as unknown as Bot;
  assert.deepEqual(nearestBank(bot), new Vec3(36, 64, 0));
});

test('a single unsupported block fails before walking out of shelter', async () => {
  const { placeAt } = await import('../src/actions/build.ts');
  const bot = { blockAt: () => ({ name: 'air' }) };
  const ctx = { bot, check() {} } as unknown as import('../src/actions/runtime.ts').ActionContext;
  const p = new Vec3(0, 65, 0);
  await assert.rejects(placeAt(ctx, 'sand', p), (e: any) => /would fall/.test(e.message) && /1 sandstone from 4 sand/.test(e.hint));
  await assert.rejects(placeAt(ctx, 'red_sand', p), (e: any) => /1 red_sandstone from 4 red_sand/.test(e.hint));
  assert.equal(await placeAt(ctx, 'stone', p), 'no_support');
});

test('build budgets only unique new placements and replacements of owned blocks', async () => {
  const { build } = await import('../src/actions/build.ts');
  const { builtBlocks } = await import('../src/body/body.ts');
  const bot = {
    username: 'test-build-budget',
    registry: { itemsByName: { cobblestone: {} }, blocksByName: { cobblestone: {} } },
    inventory: { items: () => [], slots: [] },
    blockAt: (p: Vec3) => ({ name: ['air', 'stone', 'dirt', 'cobblestone'][p.x] }),
  } as unknown as Bot;
  const ctx = { bot } as unknown as import('../src/actions/runtime.ts').ActionContext;
  const positions = [0, 1, 2, 3, 0].map(x => new Vec3(x, 64, 0));
  builtBlocks(bot).set('2,64,0', 'dirt');
  await assert.rejects(build(ctx, { item: 'cobblestone', positions }), /need 2 cobblestone/);
  builtBlocks(bot).clear();
  await assert.rejects(build(ctx, { item: 'cobblestone', positions }), /need 1 cobblestone/);
});

test('shelter preserves owned workstations and storage while counting ordinary replacements', async () => {
  const { build } = await import('../src/actions/build.ts');
  const { builtBlocks } = await import('../src/body/body.ts');
  const row = ['crafting_table', 'furnace', 'chest', 'sand'];
  const bot = {
    username: 'test-shelter-stations',
    registry: { itemsByName: { stone: {} }, blocksByName: { stone: {} } },
    inventory: { items: () => [], slots: [] },
    blockAt: (p: Vec3) => ({ name: row[p.x] }),
  } as unknown as Bot;
  const ctx = { bot } as unknown as import('../src/actions/runtime.ts').ActionContext;
  row.forEach((name, x) => builtBlocks(bot).set(x + ',64,0', name));
  const box = { item: 'stone', from: new Vec3(0, 64, 0), to: new Vec3(3, 64, 0) };
  await assert.rejects(build(ctx, { ...box, shape: 'shelter' }), /need 1 stone/);
  await assert.rejects(build(ctx, { ...box, shape: 'fill' }), /need 4 stone/);
  builtBlocks(bot).clear();
});

test('building reports standing room and the actual final position relative to the interior', async () => {
  const { interiorReport } = await import('../src/actions/build.ts');
  const a = new Vec3(0, 64, 0), b = new Vec3(2, 66, 2), center = new Vec3(1, 64, 1);
  assert.match(interiorReport('hollow_box', a, b, center), /1×1×1.*too small/);
  assert.match(interiorReport('shelter', b, a, center), /1×2×1.*inside/);
  assert.match(interiorReport('shelter', a, b, center.offset(0, -2, 0)), /outside/);
  assert.match(interiorReport('hollow_box', b, a.offset(0, -1, 0), center), /1×2×1.*inside/);
});

test('material shortage suggests sufficient stable building supplies only', async () => {
  const { materialOptions } = await import('../src/actions/build.ts');
  const items = Object.entries({ sand: 40, brown_terracotta: 34, orange_terracotta: 17,
    chest: 32, stone: 12, coal: 42, dirt: 24, magma_block: 30 }).map(([name, count]) => ({ name, count }));
  const bot = {
    inventory: { items: () => items, slots: [] },
    registry: { blocksByName: Object.fromEntries(items.filter(i => i.name !== 'coal')
      .map(i => [i.name, { boundingBox: 'block', transparent: false }])) },
  } as unknown as Bot;
  assert.equal(materialOptions(bot, 22, 'orange_terracotta'), 'brown_terracotta ×34, dirt ×24');
});

test('lost tracking alone does not establish a death, including when an unrelated entity died', async () => {
  const { EventEmitter } = await import('node:events');
  const { attack } = await import('../src/actions/life.ts');
  for (const confirmed of [false, true]) {
    const target = { name: 'rabbit', position: new Vec3(7, 64, 0), isValid: true };
    const bot = Object.assign(new EventEmitter(), {
      entities: { 2: target }, entity: { position: new Vec3(0, 64, 0) },
      inventory: { items: () => [], slots: [] }, blockAt: () => null,
      pathfinder: { setGoal(goal: unknown) {
        if (!goal) return;
        bot.emit('entityDead', confirmed ? target : { ...target });
        target.isValid = false;
      } },
    });
    const ctx = { bot, check() {}, progress() {}, signal: new AbortController().signal } as unknown as import('../src/actions/runtime.ts').ActionContext;
    const result = attack(ctx, { target: 'rabbit' });
    if (confirmed) assert.match(await result, /killed 1 rabbit/);
    else await assert.rejects(result, /without a confirmed death/);
    assert.equal(bot.listenerCount('entityDead'), 0);
  }
});

test('lava above a dig target blocks the approach before movement, digging or pickup', async () => {
  const { dig, checkLavaExposure } = await import('../src/actions/gather.ts');
  const { goTo } = await import('../src/actions/movement.ts');
  const { use } = await import('../src/actions/farm.ts');
  const target = new Vec3(10, -16, 10);
  let lava = target.offset(0, 1, 0);
  const bot = {
    entity: { position: target.offset(0, -1, -1) },
    blockAt: (p: Vec3) => ({ name: lava.equals(p) ? 'lava' : 'deepslate' }),
  } as unknown as Bot;
  const ctx = { bot, check() {}, progress() {}, signal: new AbortController().signal } as unknown as import('../src/actions/runtime.ts').ActionContext;
  await assert.rejects(dig(ctx, target), /would expose lava/);
  await assert.rejects(use(ctx, { x: lava.x, y: lava.y, z: lava.z, item: 'water_bucket' }), /no solid face/);
  await assert.rejects(goTo(ctx, { x: target.x, y: target.y, z: target.z, range: 0 }), /contains lava/);
  lava = target.offset(1, 0, 0);
  assert.throws(() => checkLavaExposure(bot, target), /expose lava/);
  lava = target.offset(0, -1, 0);
  assert.doesNotThrow(() => checkLavaExposure(bot, target));
  bot.entity.position = target.offset(0, 1, 0);
  assert.throws(() => checkLavaExposure(bot, target), /expose lava/);
});

test('cactus contact selects a solid landing over a cliff and releases forward after moving', async () => {
  const { EventEmitter } = await import('node:events');
  const { watchContact } = await import('../src/body/contact.ts');
  let safe = false, pressed = false;
  let look: Vec3 | undefined;
  const bot = Object.assign(new EventEmitter(), {
    health: 18, entity: { position: new Vec3(0.5, 71.9375, 0.5) },
    blockAt(p: Vec3) {
      const name = p.equals(new Vec3(0, 71, 0)) ? 'cactus' : safe && p.equals(new Vec3(-1, 69, 0)) ? 'sand' : 'air';
      return { position: p, name, boundingBox: name === 'air' ? 'empty' : 'block', getProperties: () => ({}) };
    },
    async lookAt(p: Vec3) { look = p; },
    setControlState(key: string, value: boolean) { assert.equal(key, 'forward'); pressed = value; },
  });
  const check = watchContact(bot as unknown as Bot);
  assert.equal(check(), 'cactus');
  bot.emit('physicsTick');
  assert.equal(pressed, false);
  safe = true;
  assert.equal(check(), 'cactus');
  bot.emit('physicsTick');
  assert.equal(look?.x, -0.5);
  assert.equal(pressed, true);
  bot.entity.position = new Vec3(-0.4, 70, 0.5);
  bot.emit('physicsTick');
  assert.equal(pressed, false);
  assert.equal(check(), undefined);
});

test('crafting replans only the outstanding count after an ingredient disappears', async () => {
  const { craft } = await import('../src/actions/craft.ts');
  const names = ['log', 'plank', 'tile'];
  const items = names.map((name, id) => ({ name, id }));
  const stock = [3, 0, 1];
  const recipe = (id: number) => ({ delta: [{ id: id - 1, count: -1 }, { id, count: 1 }], result: { id, count: 1 } });
  const attempts: number[] = [];
  const bot = {
    registry: { items, itemsByName: Object.fromEntries(items.map(i => [i.name, i])) },
    inventory: { items: () => names.map((name, id) => ({ name, count: stock[id] })), slots: [] },
    recipesAll: (id: number) => id ? [recipe(id)] : [],
    recipesFor: (id: number) => [recipe(id)],
    async craft(r: ReturnType<typeof recipe>, n: number) {
      attempts.push(n);
      if (attempts.length === 1) {
        stock[0]--;
        stock[2]++;
        throw new Error('missing ingredient');
      }
      stock[r.result.id - 1] -= n;
      stock[r.result.id] += n;
    },
  };
  const ctx = { bot, check() {}, progress() {} } as unknown as import('../src/actions/runtime.ts').ActionContext;
  await craft(ctx, { item: 'tile', count: 3 });
  assert.deepEqual(attempts, [3, 2, 2]);
  assert.deepEqual(stock, [0, 0, 4]);
});

test('reported damage outranks a nearby rider and is consumed once', async () => {
  const { EventEmitter } = await import('node:events');
  const { watchVitals, nearestHostile } = await import('../src/body/body.ts');
  const { EventBus } = await import('../src/body/events.ts');
  const bus = new EventBus();
  const vehicle = { position: new Vec3(2, 0, 0), isValid: true, passengers: [] as unknown[] };
  const rider = { name: 'husk', position: new Vec3(50, 0, 0), vehicle };
  vehicle.passengers.push(rider);
  const bot = Object.assign(new EventEmitter(), {
    health: 20, food: 20, entity: { position: new Vec3(0, 0, 0) },
    entities: { 1: rider }, oxygenLevel: 20, blockAt: () => null,
  });
  const body = bot as unknown as Bot;
  watchVitals(body, bus, () => 0);
  assert.equal(nearestHostile(body, 6), rider);
  bot.emit('entityHurt', bot.entity, { name: 'skeleton', position: new Vec3(8, 0, 0) });
  bot.health = 18;
  bot.emit('health');
  assert.match(bus.drain()[0], /from skeleton 8m/);
  bot.emit('entityHurt', rider, bot.entity);
  bot.health = 16;
  bot.emit('health');
  assert.match(bus.drain()[0], /near husk 2m/);
  vehicle.passengers.length = 0;
  assert.equal(nearestHostile(body, 6), null);
});
