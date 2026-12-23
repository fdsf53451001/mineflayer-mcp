// Preloaded (node --import) before src/mcp-body.ts by flow.test.ts: no server, and actions that
// only take their time, so that what is left to test is the handling of the calls themselves.
import { EventEmitter } from 'node:events';
import { registerHooks, createRequire } from 'node:module';
import { Vec3 } from 'vec3';

const require = createRequire(import.meta.url);
const registry = require('prismarine-registry')('1.21.11'), Block = require('prismarine-block')(registry);
const stone = registry.blocksByName.stone, air = registry.blocksByName.air;

class FakeBot extends EventEmitter {
  registry = registry; health = 20; food = 20; oxygenLevel = 20; isAlive = true; heldItem = null; quickBarSlot = 0;
  game = { dimension: 'overworld', gameMode: 'survival' }; time = { timeOfDay: 1000 };
  entity = { id: 0, position: new Vec3(100.5, 64, 100.5), velocity: new Vec3(0, 0, 0), onGround: true, metadata: [0], effects: {}, height: 1.8, width: 0.6, yaw: 0, pitch: 0 };
  entities: any = { 0: this.entity }; players = {}; world = { raycast: () => null, getColumn: () => null };
  inventory = Object.assign(new EventEmitter(), { slots: Array(46).fill(null), items: () => [], emptySlotCount: () => 30 });
  _client = { write() {}, on() {}, removeListener() {} };
  pathfinder = { movements: null, setMovements(m: any) { this.movements = m; }, bestHarvestTool: () => null, setGoal() {}, stop() {}, goal: null };
  username: string;
  constructor(o: any) { super(); this.setMaxListeners(0); this.username = o.username; }
  loadPlugin() {} quit() {} chat() {} setControlState() {} getControlState() { return false; } clearControlStates() {} deactivateItem() {} activateItem() {}
  async look() {} async lookAt() {} async equip() {} async waitForChunksToLoad() {} async waitForTicks() {}
  getEquipmentDestSlot(s: string) { return ({ head: 5, torso: 6, legs: 7, feet: 8, 'off-hand': 45, hand: 36 } as any)[s]; }
  // twelve cells of wheat in a row, the last of them ripe; and water that flows, but for one source far off
  // (the body puts a search of its own here, which reads chunks this world does not have)
  get findBlocks() { return (o: any) => this.crops(o); } set findBlocks(_) {}
  crops({ matching, count }: any) {
    const wheat = registry.blocksByName.wheat, water = registry.blocksByName.water, me = this.entity.position.floored();
    if (matching({ type: wheat.id, metadata: 0 })) return Array.from({ length: 12 }, (_, i) => me.offset(i + 1, 0, 0));
    if (matching({ type: water.id, metadata: 4 })) return Array(count).fill(me.offset(2, 0, 5));
    return matching({ type: water.id, metadata: 0 }) ? [me.offset(19, 0, 5)] : [];
  }
  findBlock() { return null; }
  blockAt(p: Vec3) {
    const f = p.floored(), me = this.entity.position.floored(), x = f.x - me.x;
    if (f.y === me.y && f.z === me.z && x >= 1 && x <= 12) return Object.assign(Block.fromProperties(registry.blocksByName.wheat.id, { age: x === 12 ? 7 : 1 }, 0), { position: f });
    if (f.y === me.y && f.z === me.z + 5 && (x === 2 || x === 19)) return Object.assign(Block.fromStateId(registry.blocksByName.water.minStateId + (x === 2 ? 4 : 0), 0), { position: f });
    const b = Block.fromStateId((f.y < 64 ? stone : air).defaultState, 0); b.position = f; b.skyLight = 15; b.light = 15; return b; }
}
(globalThis as any).fakeMineflayer = { createBot(o: any) { const b = new FakeBot(o); setTimeout(() => b.emit('spawn'), 20); return b; } };
registerHooks({ resolve: (s, c, next) => s === 'mineflayer' ? { url: 'data:text/javascript,export default globalThis.fakeMineflayer', shortCircuit: true } : next(s, c) });

const { ACTION_TOOLS } = await import('../src/tools.ts');
// go_to lasts x milliseconds, and fails for z = -1
const nap = (ms: number, signal: AbortSignal) => new Promise<void>((res, rej) => { const t = setTimeout(res, ms); signal.addEventListener('abort', () => { clearTimeout(t); rej(signal.reason); }, { once: true }); });
ACTION_TOOLS.go_to.run = async (ctx: any, a: any) => { await nap(a.x, ctx.signal); if (a.z === -1) throw new Error('no way there'); return `walked ${a.x}`; };
// what cuts into a walk: z = -3, -4 a zombie walks up (and with -3 the fight ends in another world); z = -5 it does so at
// little health, and on the way out of its reach a creeper begins to swell; z = -6 a creeper does so just when the walk has
// ended; z = -7 a zombie walks up, and somebody speaks to the player during the fight; z = -8 a player hits
const mob = (bot: any, id: number, name: string, d: number, metadata: any[] = []) => { bot.entities[id] = { id, name, type: 'hostile', kind: 'Hostile mobs', position: bot.entity.position.offset(d, 0, 0), velocity: new Vec3(0, 0, 0), height: 1.8, width: 0.6, metadata, isValid: true }; };
const walk = ACTION_TOOLS.go_to.run; let told = 0;
ACTION_TOOLS.go_to.run = async (ctx: any, a: any) => {
  if (a.z <= -3 && told !== a.z) { told = a.z; if (a.z === -5) { ctx.bot.health = 5; ctx.bot.inventory.slots[45] = { name: 'shield', type: 1 }; } if (a.z >= -5 || a.z === -7) mob(ctx.bot, 7, 'zombie', 2.5); }
  if (a.z === -6) setTimeout(() => { mob(ctx.bot, 8, 'creeper', 3, Object.assign([], { 16: 1 })); ctx.bot.emit('physicsTick'); }, a.x + 40);
  if (a.z === -8) setTimeout(() => ctx.body.events.emit('hurt', 'took 2 damage (hp 18/20, from player 2m away)', { amount: 2, hp: 18, source: 'player' }, true), 50);
  return walk(ctx, a);
};
ACTION_TOOLS.attack.run = async (ctx: any) => {
  if (told === -7) { told = 0; ctx.body.events.emit('chat', 'Alex: "Tester, stop and come to me!"', { from: 'Alex', addressed: true }, true); }
  await nap(50, ctx.signal); delete ctx.bot.entities[7]; if (told === -3) ctx.bot.game.dimension = 'the_nether'; return 'killed 1 hostile'; };
ACTION_TOOLS.move_away.run = async (ctx: any) => { delete ctx.bot.entities[7]; mob(ctx.bot, 8, 'creeper', 3, Object.assign([], { 16: 1 })); ctx.bot.emit('physicsTick'); setTimeout(() => { delete ctx.bot.entities[8]; }, 1200); await nap(3000, ctx.signal); return 'ran on'; };
ACTION_TOOLS.dig.run = async (ctx: any) => { await nap(50, ctx.signal); return 'dug it'; };
