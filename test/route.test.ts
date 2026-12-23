import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Vec3 } from 'vec3';
import pf from 'mineflayer-pathfinder';

process.env.MC_DATA_ROOT ??= mkdtempSync(path.join(tmpdir(), 'route-'));
const req = createRequire(import.meta.url);
const registry = req('prismarine-registry')('1.21.11'), Block = req('prismarine-block')(registry), Item = req('prismarine-item')(registry);
for (const b of registry.blocksArray) if (/^incorrect_for_\w+_tool$/.test(b.material ?? '')) b.material = 'mineable/pickaxe';   // as createBody does
const { goals, pathfinder } = pf as any;
const { configureMovements } = await import('../src/body/body.ts'), { wayToAir } = await import('../src/actions/movement.ts');

// Solid stone below y 64, air above, and whatever is put into it. The bot stands still unless a test moves it.
function world(put: Record<string, string> = {}, items: [string, number, number?][] = [['netherrack', 64]], dimension = 'overworld') {
  const cells = new Map(Object.entries(put));
  const name = (p: Vec3) => cells.get(`${p.x},${p.y},${p.z}`) ?? (p.y < 64 ? 'stone' : 'air');
  const make = (n: string, p: Vec3) => Object.assign(Block.fromStateId(registry.blocksByName[n].defaultState, 0), { position: p });
  const inventory = items.map(([n, count, used]) => Object.assign(new Item(registry.itemsByName[n].id, count), used ? { durabilityUsed: used } : {}));
  const controls: Record<string, boolean> = Object.fromEntries(['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak'].map(k => [k, false]));
  const bot: any = Object.assign(new EventEmitter(), {
    registry, version: '1.21.11', username: 'route-test', entities: {}, game: { dimension, minY: -64 }, reads: 0,
    entity: { position: new Vec3(0.5, 64, 0.5), velocity: new Vec3(0, 0, 0), effects: {}, onGround: true, height: 1.8 },
    inventory: { items: () => inventory, slots: [] },
    blockAt(p: Vec3) { bot.reads++; const f = p.floored(); return make(name(f), f); },
    setControlState(k: string, v: boolean) { controls[k] = v; }, getControlState: (k: string) => !!controls[k], clearControlStates() { for (const k in controls) controls[k] = false; },
    stopDigging() {}, look() {}, lookAt: async () => {}, equip: async () => {},
  });
  const change = (x: number, y: number, z: number, to: string) => { const p = new Vec3(x, y, z), before = make(name(p), p); cells.set(`${x},${y},${z}`, to); bot.emit('blockUpdate', before, make(to, p)); };
  bot.setMaxListeners(50);
  pathfinder(bot);
  configureMovements(bot);
  return { bot, controls, change, cells, movements: bot.pathfinder.movements };
}
const around = (r: number, y: number, name: string, except: string[] = []) => {
  const out: Record<string, string> = {};
  for (let x = -r; x <= r; x++) for (let z = -r; z <= r; z++) if (!except.includes(`${x},${z}`)) out[`${x},${y},${z}`] = name;
  return out;
};
const cellsOf = (route: any[]) => route.map(n => `${Math.floor(n.x)},${Math.floor(n.y)},${Math.floor(n.z)}`);
const whole = (bot: any, goal: any, options = {}) => { let r: any; for ({ result: r } of bot.pathfinder.getPathFromTo(bot.pathfinder.movements, bot.entity.position, goal, options)); return r; };
const tick = (bot: any) => bot.emit('physicsTick');

test('a search remembers the cells it has read, finds the same route, and forgets them at its end', () => {
  const wall: Record<string, string> = {};
  for (let y = 64; y < 70; y++) for (let z = -4; z <= 4; z++) wall[`3,${y},${z}`] = 'stone';
  const { bot, movements } = world(wall);
  const goal = new goals.GoalBlock(7, 64, 0);
  bot.reads = 0;
  const quick = whole(bot, goal), reads = bot.reads;
  assert.equal(movements.known, null);
  const cached = movements.getBlock;
  movements.getBlock = movements.readBlock;
  bot.reads = 0;
  const plain = whole(bot, goal);
  movements.getBlock = cached;
  assert.deepEqual(cellsOf(quick.path), cellsOf(plain.path));
  assert.equal(quick.cost, plain.cost);
  assert.ok(reads * 3 < bot.reads, `${reads} against ${bot.reads}`);
});

test('a search that has only begun says nothing; one that found no way says so', async () => {
  const { bot } = world();
  let ended = '';
  bot.pathfinder.setGoal = () => {};
  bot.pathfinder.goto(new goals.GoalBlock(9, 64, 0)).then(() => { ended = 'arrived'; }, (e: Error) => { ended = e.name; });
  const step = (x: number) => ({ x, y: 64, z: 0 });
  const settle = () => new Promise(r => setTimeout(r, 5));
  bot.emit('path_update', { status: 'partial', path: [] });
  await settle(); assert.equal(ended, '');
  bot.emit('path_update', { status: 'timeout', path: [step(1), step(5)] });      // out of time, but nearer: walk it and look on
  await settle(); assert.equal(ended, '');
  bot.emit('path_update', { status: 'timeout', path: [step(1)] });               // out of time and hardly nearer
  await settle(); assert.equal(ended, 'Timeout');
  bot.pathfinder.goto(new goals.GoalBlock(9, 64, 0)).catch((e: Error) => { ended = e.name; });
  bot.emit('path_update', { status: 'noPath', path: [] });
  await settle(); assert.equal(ended, 'NoPath');
});

test('nobody walks on a route that is still being searched', () => {
  const { bot, controls } = world();
  bot.pathfinder.tickTimeout = 0;                       // a slice ends before it finds anything
  controls.forward = true;
  bot.pathfinder.setGoal(new goals.GoalBlock(9, 64, 0));
  controls.forward = true;
  tick(bot);
  assert.equal(bot.pathfinder.isThinking(), true);
  assert.equal(bot.pathfinder.isMoving(), false);
  assert.equal(controls.forward, false);
});

test('the block the walk digs does not send it back to the start of a search; one that others place does', async () => {
  const wall: Record<string, string> = { ...around(9, 66, 'bedrock') };
  for (let y = 64; y < 66; y++) for (let z = -9; z <= 9; z++) wall[`1,${y},${z}`] = 'dirt';
  const { bot, change } = world(wall);
  let searches = 0;
  bot.on('path_update', () => searches++);
  bot.dig = () => new Promise(() => {});                 // the server's answer is given by hand
  bot.pathfinder.setGoal(new goals.GoalBlock(5, 64, 0));
  tick(bot); tick(bot);
  assert.equal(bot.pathfinder.isMining(), true);
  change(1, 65, 0, 'air');
  assert.equal(bot.pathfinder.isMoving(), true);
  assert.equal(searches, 1);
  change(3, 64, 0, 'short_grass');                       // makes no difference to a walker
  assert.equal(bot.pathfinder.isMoving(), true);
  change(3, 64, 0, 'stone');
  assert.equal(bot.pathfinder.isMoving(), false);
});

test('a diagonal step does not brush lava, fire or a cactus, and a drop does not end on them', () => {
  for (const [name, y] of [['lava', 63], ['fire', 64], ['soul_fire', 64], ['cactus', 64], ['sweet_berry_bush', 64], ['magma_block', 63]] as const) {
    const moves = world({ [`1,${y},0`]: name }).movements.getNeighbors(Object.assign(new Vec3(0, 64, 0), { remainingBlocks: 0 })).map((n: any) => `${n.x},${n.y},${n.z}`);
    assert.ok(!moves.includes('1,64,1') && !moves.includes('1,64,-1'), `${name}: ${moves}`);
    assert.ok(moves.includes('-1,64,1'), name);
  }
  for (const name of ['soul_fire', 'sweet_berry_bush']) {
    const pit: Record<string, string> = { '1,63,0': 'air', '1,62,0': 'air', '1,61,0': name };
    const moves = world(pit).movements.getNeighbors(Object.assign(new Vec3(0, 64, 0), { remainingBlocks: 0 })).map((n: any) => `${n.x},${n.y},${n.z}`);
    assert.ok(!moves.includes('1,61,0'), name);
  }
});

test('coming to a stop at an edge does not put the player over the drop', () => {
  const { bot } = world({ ...around(3, 63, 'air', ['0,0']), ...around(3, 62, 'air', ['0,0']) });
  bot.entity.position = new Vec3(1.2, 64, 0.5);          // the middle of the body is over the hole, its edge still on the block
  bot.pathfinder.setGoal(new goals.GoalNear(1, 64, 0, 1));
  tick(bot);
  assert.equal(Math.floor(bot.entity.position.x), 0);
});

test('soft rock is dug with the good pickaxe while it has plenty of use left, then with the stone one', () => {
  const pick = (items: [string, number, number?][], block = 'stone') => { const { bot } = world({ '0,64,5': block }, items); return bot.pathfinder.bestHarvestTool(bot.blockAt(new Vec3(0, 64, 5)))?.name; };
  assert.equal(pick([['stone_pickaxe', 1], ['iron_pickaxe', 1]]), 'iron_pickaxe');
  assert.equal(pick([['stone_pickaxe', 1], ['iron_pickaxe', 1, 200]]), 'stone_pickaxe');                       // 250 uses
  assert.equal(pick([['stone_pickaxe', 1], ['iron_pickaxe', 1, 200]], 'obsidian'), 'iron_pickaxe');
  assert.equal(pick([['stone_pickaxe', 1], ['diamond_pickaxe', 1, 1400], ['iron_pickaxe', 1]]), 'iron_pickaxe');
  assert.equal(pick([['iron_pickaxe', 1, 240]]), 'iron_pickaxe');
});

test('the step that failed is not taken again while there is another', async () => {
  const { recoveryMovements } = await import('../src/actions/movement.ts');
  const { bot, movements } = world();
  const goal = new goals.GoalBlock(4, 64, 0);
  const first = whole(bot, goal).path[0];
  const failed = Object.assign(new Vec3(0, 64, 0), { to: new Vec3(Math.floor(first.x), Math.floor(first.y), Math.floor(first.z)) });
  bot.pathfinder.setMovements(recoveryMovements(movements, [failed]));
  assert.notEqual(cellsOf(whole(bot, goal).path)[0], cellsOf([first])[0]);
});

test('a step the walk stops at is done by hand; one that fails is named, and the next walk avoids it', async () => {
  const { gotoGoal } = await import('../src/actions/movement.ts');
  const { bot, change, movements } = world({ '1,64,0': 'dirt', '1,65,0': 'dirt' }, [['stone_pickaxe', 1], ['netherrack', 64]]);
  const dug: string[] = [], used: boolean[] = [];
  Object.assign(bot, {
    health: 20, food: 20, digTime: () => 50, canSeeBlock: () => true, targetDigBlock: null, waitForTicks: async () => {}, heldItem: null,
    async dig(b: any) { dug.push(`${b.position.x},${b.position.y},${b.position.z}`); change(b.position.x, b.position.y, b.position.z, 'air'); bot.emit('diggingCompleted', b); },
  });
  const node = () => Object.assign(new Vec3(1, 64, 0), { toBreak: [{ x: 1, y: 65, z: 0 }, { x: 1, y: 64, z: 0 }], toPlace: [] });
  let walks = 0;
  bot.pathfinder.goto = () => {                          // the walker plans the step and never gets it done
    used.push(bot.pathfinder.movements === movements);
    if (++walks === 2 && dug.length === 2) { bot.entity.position = new Vec3(4.5, 64, 0.5); return Promise.resolve(); }
    bot.emit('path_update', { status: 'success', path: [node()] });
    return new Promise(() => {});
  };
  const ctx: any = { bot, signal: new AbortController().signal, check() {}, progress() {} };
  await gotoGoal(ctx, new goals.GoalBlock(4, 64, 0), { label: 'to the test', stuckMs: 4000 });
  assert.deepEqual(dug, ['1,65,0', '1,64,0']);
  assert.equal(used[0], true);

  bot.entity.position = new Vec3(0.5, 64, 0.5);
  change(1, 64, 0, 'dirt'); walks = 5; used.length = 0;
  await assert.rejects(gotoGoal(ctx, new goals.GoalBlock(4, 64, 0), { label: 'to the test', stuckMs: 1000 }), (e: any) => {
    assert.equal(e.code, 'STUCK');
    assert.match(e.message, /the step that fails: .*\(0,64,0\).* → .*\(1,64,0\).*dig dirt at .*\(1,64,0\)/);
    return true;
  });
  assert.deepEqual(used, [false]);                       // another call: it knows where the last one stopped
  assert.equal(bot.pathfinder.movements, movements);     // the usual rules are back after the walk
});

test('a small step up under a ceiling that gets lower: the ceiling over it is dug too', () => {
  // a tunnel in rock, two high, three over the start; soul sand under the start, rock under the next cell
  const rock: Record<string, string> = {};
  for (let x = -2; x <= 6; x++) for (let z = -2; z <= 2; z++) for (let y = 64; y < 68; y++) if (z || y >= 66 && !(x === 0 && y === 66)) rock[`${x},${y},${z}`] = 'stone';
  const from = Object.assign(new Vec3(0, 64, 0), { remainingBlocks: 0 });
  const digs = (put: Record<string, string>) => world(put).movements.getNeighbors(from).find((n: any) => `${n}` === `${new Vec3(1, 64, 0)}`)?.toBreak.map((b: any) => `${b.x},${b.y},${b.z}`);
  assert.deepEqual(digs({ ...rock, '0,63,0': 'soul_sand' }), ['1,66,0']);
  assert.deepEqual(digs(rock), []);
  assert.deepEqual(digs({ ...rock, '0,63,0': 'soul_sand', '0,66,0': 'stone' }), []);
});

test('in mid-jump a search begins where the player will come down, and a stop does not move it aside', () => {
  const { bot } = world({ '1,64,0': 'stone' });
  let from: any;
  const search = bot.pathfinder.getPathFromTo;
  bot.pathfinder.getPathFromTo = (m: any, start: Vec3, ...rest: any[]) => { from = start; return search(m, start, ...rest); };
  Object.assign(bot.entity, { onGround: false, position: new Vec3(0.75, 65.6, 0.5) });      // over (0,63,0), beside the higher (1,64,0)
  bot.pathfinder.tickTimeout = 0;                       // (it only begins)
  bot.pathfinder.setGoal(new goals.GoalBlock(-5, 64, 0));
  tick(bot);
  assert.equal(from.y, 64);
  bot.pathfinder.setGoal(null);
  assert.equal(bot.entity.position.x, 0.75);
});

test('whoever walks against a wall does not get into it, wherever the wall is', () => {
  const Physics = req('mineflayer-pathfinder/lib/physics.js'), { PlayerState } = req('prismarine-physics');
  for (let n = -40; n <= 40; n++) for (const side of [1, -1]) {
    // the wall is the cell at x = n; the player comes from its east (side 1) or its west
    const wall: Record<string, string> = {};
    for (let y = 64; y < 68; y++) for (let z = -1; z <= 1; z++) wall[`${n},${y},${z}`] = 'stone';
    const { bot } = world(wall);
    bot.physics = req('prismarine-physics').Physics(registry, { getBlock: (p: Vec3) => bot.blockAt(p) });
    Object.assign(bot, { jumpTicks: 0, jumpQueued: false, controlState: {} });
    Object.assign(bot.entity, { yaw: 0, isInWater: false, isInLava: false, isInWeb: false, attributes: {} });
    const state = new PlayerState(bot, { forward: true, back: false, left: false, right: false, jump: false, sprint: true, sneak: false });
    state.pos = new Vec3(n + 0.5 + side * 1.4, 64, 0.5);
    const walk = new Physics(bot);
    walk.simulateUntil(() => false, walk.getController(new Vec3(n + 0.5, 64, 0.5), true, true), 30, state);
    assert.ok(Math.abs(state.pos.x - (n + 0.5)) >= 0.8 - 1e-9, `wall at ${n}, side ${side}: ${state.pos.x}`);
  }
});

test('a drop is stepped down, not jumped, also by a player that sneaks', () => {
  // three down, and past the narrow landing a deeper drop
  const pit: Record<string, string> = {};
  for (let x = 1; x < 9; x++) for (let z = -2; z <= 2; z++) for (let y = x === 1 ? 61 : 58; y < 64; y++) pit[`${x},${y},${z}`] = 'air';
  for (const sneak of [false, true]) {
    const { bot, controls } = world(pit);
    bot.physics = req('prismarine-physics').Physics(registry, { getBlock: (p: Vec3) => bot.blockAt(p) });
    Object.assign(bot, { jumpTicks: 0, jumpQueued: false, controlState: controls });
    Object.assign(bot.entity, { yaw: 0, isInWater: false, isInLava: false, isInWeb: false, attributes: {}, position: new Vec3(0.5, 64, 0.5) });
    bot.pathfinder.setGoal(new goals.GoalBlock(1, 61, 0));
    controls.sneak = sneak;
    tick(bot);
    assert.equal(controls.forward, true);
    assert.ok(!controls.jump, `sneak ${sneak}`);
  }
});

test('a cell that is open already is not dug again, and a reset during a dig keeps the listeners of others', () => {
  const wall: Record<string, string> = { ...around(9, 66, 'bedrock') };
  for (let y = 64; y < 66; y++) for (let z = -9; z <= 9; z++) for (const x of [1, 2]) wall[`${x},${y},${z}`] = 'dirt';
  const { bot, cells } = world(wall);
  const dug: string[] = [];
  let heard = 0;
  bot.on('diggingCompleted', () => heard++);
  bot.dig = (b: any) => { dug.push(`${b.name} ${b.position.x},${b.position.y},${b.position.z}`); return new Promise(() => {}); };
  bot.pathfinder.setGoal(new goals.GoalBlock(5, 64, 0));
  bot.once('path_update', () => cells.set('1,65,0', 'air'));      // opened by an earlier step of the route
  tick(bot); tick(bot);
  return new Promise<void>(r => setTimeout(r, 5)).then(() => {
    assert.deepEqual(dug, ['dirt 1,64,0']);
    bot.pathfinder.setGoal(null);
    bot.emit('diggingCompleted', null);
    assert.equal(heard, 1);
    bot.emit('diggingCompleted', null);
    assert.equal(heard, 2);
  });
});

test('a stop in the air beside a wall does not put the player into the wall', () => {
  const { bot } = world(Object.fromEntries([64, 65, 66, 67].map(y => [`1,${y},0`, 'stone'])));
  Object.assign(bot.entity, { onGround: false, position: new Vec3(0.7000001, 65.2, 0.5) });
  bot.pathfinder.setGoal(new goals.GoalBlock(0, 65, 0));      // (is there already: it stops)
  tick(bot);
  assert.equal(Math.floor(bot.entity.position.x), 0);
});

test('no diagonal round a corner of rock when there is no floor on the other side of it', () => {
  const moves = (put: Record<string, string>) => world(put).movements.getNeighbors(Object.assign(new Vec3(0, 64, 0), { remainingBlocks: 0 })).map((n: any) => `${n.x},${n.y},${n.z}`);
  const corner = { '0,64,1': 'stone', '0,65,1': 'stone' };
  const hole = Object.fromEntries([60, 61, 62, 63].map(y => [`1,${y},0`, 'air']));
  assert.ok(moves(corner).includes('1,64,1'));
  assert.ok(moves(hole).includes('1,64,1'));
  assert.ok(!moves({ ...corner, ...hole }).includes('1,64,1'));
});

test('whoever hangs on an edge when the walk is given up is put back onto the block', () => {
  const pit = Object.fromEntries([58, 59, 60, 61, 62, 63].flatMap(y => [-1, 0, 1].map(z => [`1,${y},${z}`, 'air'])));
  const { bot, controls } = world(pit);
  bot.pathfinder.tickTimeout = 0;
  bot.entity.position = new Vec3(1.29, 64, 0.5);        // the edge of the body is still 1 cm over (0,63,0)
  bot.entity.velocity = new Vec3(0.01, 0, 0);
  controls.sneak = true;
  bot.pathfinder.setGoal(null);
  assert.equal(bot.entity.position.x, 0.5);
  assert.equal(bot.entity.velocity.x, 0);
  assert.equal(controls.sneak, false);
});

test('in the air over water a search does not begin at the bottom, and one in lava keeps the player up', () => {
  const pool = (what: string) => Object.assign({}, ...[61, 62, 63].map(y => around(3, y, what)));
  const { bot, controls } = world(pool('water'));
  let from: any;
  const search = bot.pathfinder.getPathFromTo;
  bot.pathfinder.getPathFromTo = (m: any, start: Vec3, ...rest: any[]) => { from = start; return search(m, start, ...rest); };
  Object.assign(bot.entity, { onGround: false, position: new Vec3(0.5, 64.3, 0.5) });
  bot.pathfinder.setGoal(new goals.GoalBlock(8, 64, 0));
  tick(bot);
  assert.ok(from.y >= 64);
  assert.equal(controls.jump, false);
  const hot = world(pool('lava'));
  Object.assign(hot.bot.entity, { onGround: false, isInLava: true, position: new Vec3(0.5, 63.4, 0.5) });
  hot.bot.pathfinder.tickTimeout = 0;
  hot.bot.pathfinder.setGoal(new goals.GoalBlock(8, 64, 0));
  tick(hot.bot);
  assert.equal(hot.controls.jump, true);
});

test('a walk that is there already ends well: in the air above the goal, and on soul sand', async () => {
  const { gotoGoal } = await import('../src/actions/movement.ts');
  const go = async (bot: any, goal: any) => {
    const ctx: any = { bot, signal: new AbortController().signal, check() {}, progress() {} }, clock = setInterval(() => tick(bot), 10);
    try { await gotoGoal(ctx, goal); } finally { clearInterval(clock); }
    assert.equal(bot.pathfinder.goal, null);
  };
  const { bot } = world();
  Object.assign(bot.entity, { onGround: false, position: new Vec3(0.5, 65.3, 0.5) });
  setTimeout(() => Object.assign(bot.entity, { onGround: true, position: new Vec3(0.5, 64, 0.5) }), 200);
  await go(bot, new goals.GoalBlock(0, 64, 0));
  const soul = world({ '0,63,0': 'soul_sand' }).bot;
  soul.entity.position = new Vec3(0.5, 63.875, 0.5);
  await go(soul, new goals.GoalBlock(0, 64, 0));
});

test('a walk that is interrupted late does not leave the next ones a shorter time to search', async () => {
  const { gotoGoal } = await import('../src/actions/movement.ts');
  const { bot } = world(), usual = bot.pathfinder.thinkTimeout, ends: (() => void)[] = [];
  bot.pathfinder.goto = () => new Promise<void>(r => ends.push(() => { bot.entity.position = new Vec3(4.5, 64, 0.5); r(); }));
  const ctx: any = { bot, signal: new AbortController().signal, check() {}, progress() {} };
  const first = gotoGoal(ctx, new goals.GoalBlock(4, 64, 0), { stuckMs: 2500 });
  await new Promise(r => setTimeout(r, 5));
  const second = gotoGoal(ctx, new goals.GoalBlock(4, 64, 0));
  await new Promise(r => setTimeout(r, 5));
  ends[0](); await first; ends[1](); await second;
  assert.equal(bot.pathfinder.thinkTimeout, usual);
});

test('a reset while backing up to an edge lets go of those keys', () => {
  const pit = Object.fromEntries([58, 59, 60, 61, 62, 63].flatMap(y => [-9, -8, -7, -6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(z => [`1,${y},${z}`, y === 59 ? 'stone' : 'air'])));
  const { bot, controls, change } = world(pit);
  bot.pathfinder.setGoal(new goals.GoalBlock(4, 64, 0));
  tick(bot);
  assert.equal(controls.back && controls.sneak, true);
  change(1, 63, -1, 'stone');                            // somebody else builds beside it
  assert.equal(controls.back || controls.sneak, false);
});

test('a route goes round a harmful cloud', () => {
  const { bot } = world();
  const goal = new goals.GoalBlock(10, 64, 0), inside = (n: any) => Math.hypot(n.x - 5, n.z) < 2.5;
  assert.ok(whole(bot, goal).path.some(inside));
  bot.entities[7] = { id: 7, name: 'area_effect_cloud', isValid: true, position: new Vec3(5.5, 64, 0.5), metadata: { 8: 3 } };
  const other = world();
  other.bot.entities[7] = bot.entities[7];
  const round = whole(other.bot, goal);
  assert.equal(round.status, 'success');
  assert.ok(!round.path.some(inside), cellsOf(round.path).join(' '));
});

test('a pillar may be built as high as it takes; a bridge over a drop may not', () => {
  const { bot } = world({}, [['netherrack', 64]]);
  const up = whole(bot, new goals.GoalBlock(0, 76, 0));
  assert.equal(up.status, 'success');
  assert.ok(up.path.length <= 14, `${up.path.length} steps`);
  const ledge: Record<string, string> = {};
  for (let x = 1; x < 8; x++) for (let z = -9; z <= 9; z++) for (let y = 40; y < 64; y++) ledge[`${x},${y},${z}`] = 'air';
  const other = world(ledge);
  other.bot.pathfinder.thinkTimeout = 2000;
  assert.ok(!whole(other.bot, new goals.GoalBlock(9, 64, 0)).path.some((n: any) => n.x > 0.9 && n.x < 7.1 && n.z > -9 && n.z < 9 && n.y > 55));
});

test('under a ceiling the way to air leads round the corner', () => {
  const cells: Record<string, string> = { '0,64,0': 'water', '0,65,0': 'water', '1,64,0': 'water', '1,65,0': 'water', '1,66,0': 'water', '1,67,0': 'air', '1,68,0': 'air' };
  const at = (p: Vec3) => { const name = cells[`${p.x},${p.y},${p.z}`] ?? 'stone'; return { name, boundingBox: name === 'stone' ? 'block' : 'empty' }; };
  assert.deepEqual(wayToAir(at, new Vec3(0, 64, 0))?.map(String), ['(0, 64, 0)', '(1, 64, 0)', '(1, 65, 0)', '(1, 66, 0)']);
  delete cells['1,67,0'];
  assert.equal(wayToAir(at, new Vec3(0, 64, 0)), null);
});
