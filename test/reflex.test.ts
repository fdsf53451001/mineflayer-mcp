import { Vec3 } from 'vec3';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Arbiter } from '../src/reflex/arbiter.ts';
import { breakOff, closingIn, pillarNeeded, sweepsNeutral } from '../src/actions/life.ts';
import { noteBlow } from '../src/body/body.ts';

const sword = { name: 'iron_sword', type: 1, count: 1 }, beef = { name: 'cooked_beef', type: 2, count: 5 };
const mob = (name: string, x: number, id = 1) => ({ id, name, type: 'hostile', kind: 'Hostile mobs', isValid: true, height: 1.8, width: 0.6, position: new Vec3(x, 64, 0) });
function world(o: any = {}) {
  const me = { id: 0, position: new Vec3(0, 64, 0), metadata: o.metadata ?? [0], effects: {}, isInLava: o.lava };
  const items = o.items ?? [sword, beef];
  return { entity: me, health: o.health ?? 20, food: o.food ?? 20, heldItem: null, game: { dimension: 'overworld' }, players: o.players ?? {},
    registry: { foodsByName: { cooked_beef: { foodPoints: 8, saturation: 12, effectiveQuality: 20 } }, itemsByName: {} },
    inventory: { items: () => items, slots: [] as any[] }, world: { raycast: () => null }, blockAt: () => null,
    entities: Object.fromEntries([me, ...(o.mobs ?? [])].map((e: any) => [e.id, e])) } as any;
}
const reflexes = (bot: any, o: any = {}) => Object.assign(Object.create(Arbiter.prototype), { bot: () => bot, on: o.on ?? true, runner: { busy: !!o.doing, current: o.doing ? { name: o.doing, args: o.args ?? {}, started: Date.now() - (o.for ?? 0) } : null }, hits: o.hits ?? [], ate: 0, breathed: 0 }) as Arbiter;

test('with nothing pressing nothing is done', () => assert.equal(reflexes(world()).need(), null));

test('a mob at arm\'s length is struck in good health and fled in bad, whatever goes on', () => {
  assert.equal(reflexes(world({ mobs: [mob('zombie', 3)] }), { doing: 'dig' }).need()?.tool, 'attack');
  assert.equal(reflexes(world({ health: 5, mobs: [mob('zombie', 3)] })).need()?.tool, 'move_away');
});

test('a fight under way and walling oneself in are not cut short', () => {
  const bot = world({ mobs: [mob('zombie', 3)] });
  assert.equal(reflexes(bot, { doing: 'attack' }).need(), null);
  assert.equal(reflexes(bot, { doing: 'build', args: { shape: 'shelter' } }).need(), null);
  assert.equal(reflexes(bot, { doing: 'build', args: { shape: 'walls' } }).need()?.tool, 'attack');
  // the last hole of a cell: one block, or a few round the player; not a block it has to walk to, nor a house
  const hole = { x: 1, y: 64, z: 0 }, off = { x: 9, y: 64, z: 0 };
  assert.equal(reflexes(bot, { doing: 'place', args: hole }).need(), null);
  assert.equal(reflexes(bot, { doing: 'place', args: hole, for: 3000 }).need()?.tool, 'attack');
  assert.equal(reflexes(bot, { doing: 'place', args: off }).need()?.tool, 'attack');
  assert.equal(reflexes(bot, { doing: 'build', args: { stay: true, positions: [hole] } }).need(), null);
  assert.equal(reflexes(bot, { doing: 'build', args: { stay: true, positions: [hole, off] } }).need()?.tool, 'attack');
});

test('an open wound is fed while nothing goes on, fire sooner than hunger', () => {
  assert.equal(reflexes(world({ health: 15, food: 17 })).need()?.tool, 'eat');
  assert.equal(reflexes(world({ health: 15, food: 17 }), { doing: 'dig' }).need(), null);
  assert.equal(reflexes(world({ health: 13, food: 19 })).need(), null);
  assert.equal(reflexes(world({ health: 13, food: 19, metadata: [1] })).need()?.tool, 'eat');
});

test('a cloud is left as soon as its edge is there, out of work when the player stands in it', () => {
  const cloud = (x: number, radius: number) => ({ ...mob('area_effect_cloud', x), type: 'other', kind: '', metadata: Object.assign([], { 8: radius }) });
  assert.equal(reflexes(world({ mobs: [cloud(6, 3)] })).need(), null);
  assert.equal(reflexes(world({ mobs: [cloud(6, 5.5)] })).need()?.tool, 'move_away');   // (it has grown)
  assert.equal(reflexes(world({ mobs: [cloud(6, 5.5)] }), { doing: 'dig' }).need(), null);
  assert.equal(reflexes(world({ mobs: [cloud(1, 3)] }), { doing: 'pickup' }).need()?.tool, 'move_away');
  assert.equal(reflexes(world({ mobs: [cloud(1, 3)] }), { doing: 'go_to' }).need(), null);
  assert.equal(reflexes(world({ mobs: [cloud(1, 3)] }), { doing: 'go_to', hits: [{ at: Date.now(), amount: 3 }] }).need()?.tool, 'move_away');
});

test('an enderman counts as an attacker once it has struck', () => {
  const bot = world({ mobs: [mob('enderman', 2, 7)] });
  assert.equal(closingIn(bot, 5).length, 0);
  bot.entities[7].struckMe = Date.now();
  assert.equal(closingIn(bot, 5).length, 1);
});

test('a fight ends while one more blow of that mob can be borne, by the armour worn now', () => {
  const bot = world(), husk = mob('husk', 2) as any;
  assert.equal(breakOff(bot, [husk]), 6);
  noteBlow(bot, 'husk', 7);
  assert.equal(breakOff(bot, [husk]), 12);
  bot.inventory.slots[6] = { name: 'diamond_chestplate' };
  assert.equal(breakOff(bot, [husk]), 6);
  assert.equal(breakOff(bot, [mob('wither_skeleton', 2) as any]), 12);   // (the wither goes on after the blow)
});

test('from an enderman nobody runs away: it is fought, however low the health', () => {
  const angry = { ...mob('enderman', 3), metadata: Object.assign([], { 17: true }) }, bot = world({ health: 4, mobs: [angry] });
  assert.equal(breakOff(bot, [angry as any]), 0);
  assert.equal(reflexes(bot).need()?.tool, 'attack');
});
test('one stands in a cloud only at its own height: above it there is no harm', () => {
  const cloud = { id: 9, name: 'area_effect_cloud', type: 'other', isValid: true, position: new Vec3(0, 60, 0), metadata: { 8: 3 } } as any;
  assert.equal(reflexes(world({ mobs: [cloud] })).need(), null);
  cloud.position = new Vec3(0, 64, 0);
  assert.equal(reflexes(world({ mobs: [cloud] })).need()?.tool, 'move_away');
});

test('a blow that would also strike a peaceful neighbour that strikes back is told apart', () => {
  const zombie = mob('zombie', 2, 1), enderman = mob('enderman', 3, 2), cow = { ...mob('cow', 3, 3), type: 'animal', kind: 'Passive mobs' };
  assert.equal(sweepsNeutral(world({ mobs: [zombie, cow] }), zombie), false);
  assert.equal(sweepsNeutral(world({ mobs: [zombie, enderman] }), zombie), true);
  assert.equal(sweepsNeutral(world({ mobs: [zombie, { ...enderman, metadata: Object.assign([], { 17: true }) }] }), zombie), false);   // (it is at the player already)
});

test('out of air the player goes up, whatever it is about', () => {
  const bot = Object.assign(world(), { oxygenLevel: 4, blockAt: () => ({ name: 'water', boundingBox: 'empty', getProperties: () => ({}) }) });
  assert.equal(reflexes(bot, { doing: 'collect' }).need()?.tool, 'breathe');
  bot.oxygenLevel = 12;
  assert.equal(reflexes(bot, { doing: 'collect' }).need(), null);
});

test('how high up is out of reach: three above the ground around, with blocks and room for it', () => {
  const ground = (o: any = {}) => Object.assign(world({ items: [sword, { name: 'cobblestone', type: 3, count: 8 }], ...o }), { blockAt: (p: Vec3) => ({ name: 'stone', boundingBox: p.y < 64 || o.solid?.(p) ? 'block' : 'empty' }) });
  assert.equal(pillarNeeded(ground()), 3);
  assert.equal(pillarNeeded(ground({ solid: (p: Vec3) => p.x === 1 && p.y === 64 })), 4);       // (a step beside it)
  assert.equal(pillarNeeded(ground({ solid: (p: Vec3) => p.y === 67 })), null);                 // (a ceiling)
  assert.equal(pillarNeeded(ground({ items: [sword] })), null);
  assert.equal(pillarNeeded(ground({ mobs: [mob('spider', 5)] })), null);
  const up = ground(); up.entity.position = new Vec3(0, 67, 0);
  assert.equal(pillarNeeded(up), 0);
  assert.equal(pillarNeeded(ground({ solid: (p: Vec3) => p.x === 1 && p.z === 0 && p.y < 80 })), 3);   // (a trunk beside it: nobody stands on that)
  assert.equal(pillarNeeded(ground({ solid: (p: Vec3) => p.x >= 1 && p.y < 66 })), 5);                   // (a bank two high)
  assert.equal(pillarNeeded(ground(), undefined, undefined, 4), 4);                                      // (out of an enderman's reach)
});

test('one shield is enough for an archer while a walk goes on in good health; on the way to a portal a mob is still answered', () => {
  const arrow = { ...mob('arrow', 8, 5), type: 'projectile', velocity: new Vec3(-1, 0, 0) }, items = [sword, beef, { name: 'shield', type: 3, count: 1 }];
  const body = reflexes(world({ mobs: [arrow], items }), { doing: 'go_to' });
  assert.equal(body.need()?.tool, 'block');
  (body as any).shielded = Date.now();
  assert.equal(body.need(), null);
  body.bot().health = 9;
  assert.equal(body.need()?.tool, 'block');
  const way = reflexes(world({ mobs: [mob('zombie', 3)] }), { doing: 'enter_portal' });
  way.runner.current!.status = 'walking to the nether_portal, 20m';
  assert.equal(way.need()?.tool, 'attack');
  way.runner.current!.status = 'entering nether_portal from overworld';
  assert.equal(way.need(), null);
});

test('a wound of long ago does not make a tunnel a place under fire', () => {
  const arrow = { ...mob('arrow', 8, 5), type: 'projectile', velocity: new Vec3(-1, 0, 0) }, archer = mob('skeleton', 12, 6), items = [sword, beef, { name: 'shield', type: 3, count: 1 }, { name: 'cobblestone', type: 4, count: 20 }];
  const bot = world({ mobs: [arrow, archer], items });
  bot.entity.onGround = true;
  bot.blockAt = (p: Vec3) => ({ name: p.z === 0 && p.y >= 64 && p.y < 66 ? 'air' : 'stone', boundingBox: p.z === 0 && p.y >= 64 && p.y < 66 ? 'empty' : 'block' });
  const body = reflexes(bot, { doing: 'go_to', hits: [{ at: Date.now() - 600_000, amount: 3 }] });
  assert.equal(body.need()?.tool, 'block');
  (body as any).hits = [{ at: Date.now() - 1000, amount: 3 }];
  assert.equal(body.need()?.tool, 'move_away');
});

// What an event leads to: what is done at once, 'stopped' when the action only ends, null when it goes on.
function eventful(o: any) {
  const body = reflexes(world(o), o) as any, said: string[] = [];
  let done: string | null = null;
  Object.assign(body, { on: o.on ?? true, api: o.api ?? null, retreat: null, lastAsk: new Map(), observe: () => 'a zombie 2m', tell: (t: string) => { said.push(t); }, trace: { write() {} }, react: (r: any) => { done = r.tool; } });
  Object.assign(body.runner, { describe: () => o.doing, interrupt: () => { done = body.pendingReaction?.tool ?? 'stopped'; } });
  if (body.runner.current) Object.assign(body.runner.current, { status: o.status ?? '', ac: new AbortController() });
  return { body, said, send: (e: any) => body.onEvent({ urgent: true, text: '', ...e }) as Promise<void>, done: () => done as string | null };
}
function judged(e: any, o: any = {}) { const x = eventful(o); void x.send(e); return x.done(); }   // (by rules it is decided at once)
const hurt = (data: any) => ({ kind: 'hurt', data: { amount: 2, hp: 15, ...data } });

test('a scratch does not stop who is about to be out of reach: the last steps into a portal, the way out of a cloud', () => {
  const twice = [{ at: Date.now(), amount: 1 }], bite = hurt({ source: 'skeleton', amount: 1 });
  assert.equal(judged(bite, { doing: 'enter_portal', status: 'walking straight into the end_portal', hits: twice }), null);
  assert.equal(judged(bite, { doing: 'enter_portal', status: 'entering end_portal from overworld', hits: twice }), null);
  assert.equal(judged(bite, { doing: 'enter_portal', status: 'walking to the end_portal, 20m', hits: twice }), 'move_away');
  assert.equal(judged(bite, { doing: 'move_away', status: 'getting out of the harmful cloud', hits: twice }), null);
});

test('damage from nowhere drives the player off the spot; a fall, hunger and a flame it steps out of do not', () => {
  for (const o of [{}, { doing: 'dig' }]) {
    assert.equal(judged(hurt({ cause: 'unknown cause' }), o), 'move_away');
    assert.equal(judged(hurt({ cause: 'fall damage' }), o), null);
    assert.equal(judged(hurt({ cause: 'starving' }), o), null);
    assert.equal(judged(hurt({ cause: 'touching cactus' }), o), null);
    assert.equal(judged(hurt({ cause: 'touching cactus' }), { ...o, hits: [{ at: Date.now(), amount: 1 }] }), 'move_away');
  }
});

test('one arrow in good health stops no errand; the second, a wound, or having nothing to do sends the player into cover', () => {
  const arrow = hurt({ source: 'skeleton' });
  assert.equal(judged(arrow, { doing: 'collect' }), null);
  assert.equal(judged(arrow, { doing: 'collect', hits: [{ at: Date.now(), amount: 2 }] }), 'move_away');
  assert.equal(judged(arrow, { doing: 'collect', health: 11 }), 'move_away');
  assert.equal(judged(arrow), 'move_away');
});

test('low health ends an errand, not a fight or a way out', () => {
  assert.equal(judged({ kind: 'low_health' }, { doing: 'collect', health: 5 }), 'stopped');
  for (const doing of ['attack', 'move_away', 'go_to', 'eat']) assert.equal(judged({ kind: 'low_health' }, { doing, health: 5 }), null);
});

test('lava, a swelling creeper and a fireball are answered whatever goes on', () => {
  const shield = [sword, { name: 'shield', type: 3, count: 1 }], coming = (name: string) => ({ kind: 'incoming', data: { name } });
  assert.equal(judged(coming('lava'), { doing: 'dig' }), 'out_of_lava');
  assert.equal(judged(coming('creeper'), { doing: 'dig' }), 'move_away');
  assert.equal(judged(coming('creeper'), { doing: 'dig', items: shield }), 'block');
  assert.equal(judged(coming('fireball')), 'move_away');
  assert.equal(judged(coming('lava'), { doing: 'dig', on: false }), null);
});

test('blows from what the ten-times-a-second look does not take up are answered too', () => {
  const again = [{ at: Date.now(), amount: 2 }];
  for (const name of ['phantom', 'wolf']) for (const doing of [undefined, 'dig'])
    assert.equal(judged(hurt({ source: name }), { doing, hits: again, mobs: [mob(name, 2)] }), 'move_away', `${name} ${doing}`);
  assert.equal(judged(hurt({ source: 'player' }), { doing: 'dig' }), 'stopped');   // (whether that is a fight is for the client to say)
});

test('a fight that was ordered is not left for the blows it brings', () => {
  const again = [{ at: Date.now(), amount: 4 }], hit = (source: string) => hurt({ source, hp: 9 });
  assert.equal(judged(hit('ender_dragon'), { doing: 'attack', args: { target: 'ender_dragon' }, hits: again, health: 9 }), null);
  assert.equal(judged(hit('skeleton'), { doing: 'collect', hits: again, health: 9, mobs: [mob('skeleton', 2)] }), null);   // (at arm's length: struck, by need())
  assert.equal(reflexes(world({ health: 9, mobs: [mob('skeleton', 2)] }), { doing: 'collect' }).need()?.tool, 'attack');
  assert.equal(judged(hit('blaze'), { doing: 'shoot', args: { target: 'blaze' }, hits: again, health: 15 }), null);
  assert.equal(judged(hit('blaze'), { doing: 'shoot', args: { target: 'blaze' }, hits: again, health: 9 }), 'move_away');
});

test('out of the lava: a blow right after does not put anything else in its place', async () => {
  const { ActionRunner } = await import('../src/actions/runtime.ts');
  const { EventBus } = await import('../src/body/events.ts');
  for (const wait of [0, 20, 60, 100]) {
    const events = new EventBus(), bot = Object.assign(world({ health: 16 }), { clearControlStates() {}, username: 'Tester' }), trace = { write() {} } as any;
    const runner = new ActionRunner({ bot, events } as any, {} as any, trace);
    const body = new Arbiter({ on: true, api: null, bot: () => bot, runner, events, trace, observe: () => '', react: () => {} });
    const dig = runner.run('dig', {}, () => new Promise<string>(() => {}));
    await new Promise(r => setTimeout(r, 5));
    events.emit('incoming', 'you are in lava', { name: 'lava' }, true);
    await new Promise(r => setTimeout(r, wait));
    events.emit('hurt', 'took 4 damage', { amount: 4, hp: 16, cause: 'lava' }, true);
    await dig;
    assert.equal(body.pendingReaction?.tool, 'out_of_lava', `${wait} ms after`);
  }
});

test('chat stops an action when it is meant for the player', () => {
  const says = (addressed: boolean) => ({ kind: 'chat', data: { from: 'Alex', addressed } });
  const crowd = { doing: 'dig', players: { a: {}, b: {}, c: {} } };
  assert.equal(judged(says(true), crowd), 'stopped');
  assert.equal(judged(says(false), crowd), null);
  assert.equal(judged(says(false), { ...crowd, players: { a: {}, b: {} } }), 'stopped');
});

test('without reflexes the player does nothing by itself, and an action still ends when it is hurt', () => {
  assert.equal(judged(hurt({ source: 'zombie' }), { on: false, doing: 'dig' }), 'stopped');
  assert.equal(judged(hurt({ source: 'zombie' }), { on: false }), null);
  assert.equal(judged(hurt({ source: 'zombie', hp: 5 }), { on: false, doing: 'attack' }), null);
  assert.equal(judged({ kind: 'chat', data: { addressed: true } }, { on: false, doing: 'attack' }), 'stopped');
  assert.equal(reflexes(world({ mobs: [mob('zombie', 2)] }), { on: false }).need(), null);
});

// a decision API that always answers the same
const api = (stop: number, choice: string, sure = 0.9) => ({ model: 'm', at: 'http://x/systemone', ask: async () => ({ answers: { stop: { noul: stop }, react: { choice, probabilities: { [choice]: sure } } }, ms: 1 }) });
const asked = async (e: any, o: any) => { const x = eventful(o); await x.send(e); return x.done(); };

test('the decision API says whether an errand stops, and for what', async () => {
  const e = hurt({ source: 'spider' }), spider = [mob('spider', 9)];
  assert.equal(await asked(e, { doing: 'collect', api: api(0.2, 'leave') }), null);
  assert.equal(await asked(e, { doing: 'collect', api: api(0.9, 'leave') }), 'move_away');
  assert.equal(await asked(e, { doing: 'collect', api: api(0.9, 'fight_spider'), mobs: spider }), 'attack');
  assert.equal(await asked(hurt({ cause: 'unknown cause' }), { doing: 'collect', api: api(0.9, 'replan') }), 'stopped');
  assert.equal(await asked(hurt({ cause: 'unknown cause' }), { doing: 'collect', api: api(0.9, 'replan'), hits: [{ at: Date.now(), amount: 2 }] }), 'move_away');   // (blow after blow)
});

test('a fight nobody asked for is not begun on the word of the decision API', async () => {
  const near = { kind: 'hostile_near', data: { name: 'witch' } };
  assert.equal(await asked(near, { doing: 'collect', api: api(0.9, 'fight_witch'), mobs: [mob('witch', 9)] }), null);
  assert.equal(await asked(near, { doing: 'collect', api: api(0.9, 'flee_witch'), mobs: [mob('witch', 9)] }), 'move_away');
});

test('a decision API that fails is told of once, and the rules decide meanwhile', async () => {
  let works = false;
  const x = eventful({ doing: 'collect', api: { ...api(0.1, 'continue'), ask: async () => { if (!works) throw new Error('HTTP 401'); return api(0.1, 'continue').ask(); } } });
  await x.send(hurt({ cause: 'unknown cause' }));
  assert.equal(x.done(), 'move_away');
  const again = () => { x.body.lastAsk.clear(); x.body.pendingReaction = null; return x.send(hurt({ cause: 'fall damage' })); };
  await again();
  assert.equal(x.said.length, 1); assert.match(x.said[0], /m at http:\/\/x\/systemone.*HTTP 401/);
  works = true; await again();
  assert.match(x.said[1], /answers again/);
});

test('while the decision API rests after a failure the rules decide at once; what comes only once is not lost for an open question', async () => {
  const creeper = { kind: 'hostile_near', data: { name: 'creeper' } };
  assert.equal(judged(hurt({ cause: 'unknown cause' }), { doing: 'dig', api: { ...api(0, 'continue'), resting: true } }), 'move_away');
  const x = eventful({ api: { ...api(0, 'continue'), ask: () => new Promise(() => {}) } });
  void x.send(hurt({ cause: 'unknown cause' })); void x.send(creeper);
  assert.equal(x.done(), 'move_away');
  const y = eventful({ api: api(0, 'continue') });               // (nor for one that has just been answered)
  await y.send(hurt({ cause: 'unknown cause' })); assert.equal(y.done(), null);
  await y.send(creeper); assert.equal(y.done(), 'move_away');
  const z = eventful({ doing: 'collect', api: api(0.1, 'continue') });
  void z.send(hurt({ cause: 'unknown cause' })); void z.send({ kind: 'low_health', data: {} });
  assert.equal(z.done(), 'stopped');
});

test('talk that is not meant for the player is not sent to the decision API', async () => {
  let sent = 0;
  const o = { doing: 'dig', players: { a: {}, b: {}, c: {} }, api: { ...api(1, 'replan'), ask: async () => { sent++; return api(1, 'replan').ask(); } } };
  assert.equal(await asked({ kind: 'chat', data: { addressed: false } }, o), null);
  assert.equal(sent, 0);
  assert.equal(await asked({ kind: 'chat', data: { addressed: true } }, o), 'stopped');
});

test('an answer that comes when the action it was about has ended stops nothing', async () => {
  const x = eventful({ doing: 'collect', api: api(1, 'leave') }), sent = x.send(hurt({ cause: 'unknown cause' }));
  x.body.runner.current = { ...x.body.runner.current };
  await sent;
  assert.equal(x.done(), null);
});
