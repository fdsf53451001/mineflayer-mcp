// The body behind the MCP server: src/mcp.ts starts this as a child process and restarts it on `reload`, so a change
// to the body, the actions or the tools here takes effect without restarting the MCP client.
// No model in here: the client does the thinking. This is the body, its reflexes, the actions and the views.
// Nobody is logged in at start: the player joins the world when the client calls `join`, and leaves on `leave`.
// stdout carries the protocol (one JSON-RPC message per line), so everything that is logged goes to stderr,
// and to data/mcp-body.log, since the client keeps the server's stderr to itself: the place to look when an action misbehaves.
const { appendFileSync, mkdirSync, readFileSync } = await import('node:fs');
const { join: pathOf } = await import('node:path');
const { loadConfig, isLocal, ROOT, DATA } = await import('./config.ts');
const LOG = pathOf(DATA, 'mcp-body.log');
mkdirSync(DATA, { recursive: true });
const toStderr = console.error.bind(console);
console.error = (...a: unknown[]) => { toStderr(...a); try { appendFileSync(LOG, a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ') + '\n'); } catch { /* ignore */ } };
console.log = (...a: unknown[]) => console.error(...a);
// one failed background promise must not take the player's body down in the middle of a fight; it is written down instead
process.on('uncaughtException', err => console.error('[uncaught]', err?.stack ?? err));
process.on('unhandledRejection', err => console.error('[unhandled rejection]', (err as any)?.stack ?? err));

const { Vec3 } = await import('vec3');
const { createBody, stopBody, dirTo } = await import('./body/body.ts');
const { EventBus } = await import('./body/events.ts');
const { ActionRunner } = await import('./actions/runtime.ts');
const { Memory } = await import('./memory.ts');
const { Trace } = await import('./util/log.ts');
const { observe, entityDirection } = await import('./perception/observe.ts');
const { seenFrom, toldOf, findBiome } = await import('./perception/landmarks.ts');
const { topView, layerView, sideView, findFlat } = await import('./perception/view.ts');
const { daylightPhase, fmtPos, resolveBlockNames, isHostile, standsAt } = await import('./perception/world.ts');
type BotEvent = import('./body/events.ts').BotEvent;
const { ACTION_TOOLS, VIEW_TOOLS, RUN_JS } = await import('./tools.ts');
const { CROP_MAX_AGE, isMatureCrop } = await import('./actions/farm.ts');
const { loadSkills } = await import('./skills.ts');
const { say, armorToWear, block, outOfLava } = await import('./actions/life.ts');
const { surface } = await import('./actions/movement.ts');
const { bestFood } = await import('./perception/food.ts');
const { Arbiter } = await import('./reflex/arbiter.ts');
const { DecisionApi, PATIENCE: IN_TIME } = await import('./reflex/decision.ts');

// (with wrong settings the server still answers, or the client would only read that it did not start: every call says what is wrong)
let cfg: import('./config.ts').Config, wrong = '';
try { cfg = loadConfig(); } catch (err: any) { cfg = loadConfig({}); wrong = `wrong setting: ${err.message}. Correct it in the MCP client's configuration of this server (env), then restart the client`; console.error(wrong); }
const VERSION = JSON.parse(readFileSync(pathOf(ROOT, 'package.json'), 'utf8')).version;
const decision = cfg.decision ? new DecisionApi(cfg.decision) : null;
// What stands behind the reflexes, told with join. The decision API is asked something at once: that shows whether it
// answers, and has a local model loaded before it is needed.
async function reflexes(): Promise<string> {
  if (!cfg.reflexes) return 'reflexes: off, you defend yourself';
  if (!decision) return 'reflexes: by rules, no decision API is set up';
  const at = `reflexes: decision API, ${decision.model} at ${decision.at}`;
  // (the first answer may have had to wait for the model to be loaded: then the second one counts)
  return decision.probe(8000).then(first => first.ms > IN_TIME ? decision.probe(IN_TIME) : first).then(({ ms }) => `${at}, answers in ${ms} ms`, err => `${at}, DOES NOT ANSWER: ${err.message}. They go by rules until it does`);
}
const NOT_JOINED = 'not in the world yet: call join first';
type Reply = { text: string; isError: boolean };

// one player at a time, from join to leave
type Session = { name: string; where: string; body: ReturnType<typeof createBody>; events: InstanceType<typeof EventBus>; runner: InstanceType<typeof ActionRunner>; arbiter: InstanceType<typeof Arbiter>; trace: InstanceType<typeof Trace>; startedAt: number };
let s: Session | null = null;
let wake: ((e?: BotEvent) => void) | null = null;
let diedUnseen = false;                               // a death the client has not been told of yet
let cutShortAt = 0;                                    // when the client was last told that an action was cut short
// What stops a running action, and what the body does about damage between two calls, is decided by src/reflex/arbiter.ts.
let reflex: Promise<unknown> | null = null;           // a reaction of the reflexes that is running
let acting = false;                                    // a call of the client is being carried out (reflexes in it included)
// The errand under way. What ends it for good (a death, a stop, the connection gone) is written here: what comes
// between two of its runs then does not take it up again.
let errand: { over: string } | null = null;
const endErrand = (why: string) => { if (errand && !errand.over) errand.over = why; };
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
let joining: { cancel: () => void } | null = null;   // a join that is still logging in

// no `recent` (the list of last actions): an MCP client keeps its own record of what it called
const fullObservation = (x: Session = s!) => observe(x.body.bot, { events: x.events.drain(), startedAt: x.startedAt, running: x.runner.describe() });

// After an action the client needs what may have changed under it (self, time, inventory, entities, hazards, events);
// the survey of the surroundings is long and changes slowly, so only `observe` and `join` carry it.
const SURVEY = /^(resources|structures|tall builds|your changes to the world|changed near you by others|tracked drops|nearest door)\b/;
// A line that says what the last result said is left out, and all of them come again with every tenth result: what
// is told over and over fills the client's memory and hides what is new. Where the player is and who is near is always told.
// The kind of mob last asked for or attacked, told with every result however far it is: whoever is after one needs to
// know at every step where the next one stands.
let sought: { mob: string; at: number; fresh: boolean } | null = null;
function whereSought(bot: any): string {
  if (!sought || Date.now() - sought.at > 180_000 || !bot.entity) return '';
  if (sought.fresh) { sought.fresh = false; return ''; }   // (this very result lists them)
  const me = bot.entity.position, all = (Object.values(bot.entities) as any[]).filter(e => e !== bot.entity && e.isValid !== false && e.name === sought!.mob)
    .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me));
  return `${sought.mob} about (you are after them): ${all.length ? `${all.length}, ${all.slice(0, 4).map(e => `${fmtPos(e.position.floored())} ${Math.round(e.position.distanceTo(me))}m ${entityDirection(bot, e).replace('line of sight blocked', 'hidden')}`).join('; ')}` : 'none in the range the server tells of'}`;
}
let told: { lines: Set<string>; n: number; hp: number } = { lines: new Set(), n: 0, hp: 20 };
function observation(x: Session = s!): string {
  const lines = fullObservation(x).split('\n').filter(l => !SURVEY.test(l)), hp = Math.round(x.body.bot.health ?? 20);
  const after = whereSought(x.body.bot);
  if (after) lines.splice(lines.findIndex(l => l.startsWith('entities')) + 1, 0, after);
  const all = told.n % 10 === 0, lost = told.hp - hp;
  // (a countdown is news once a minute)
  const gist = (l: string) => l.startsWith('you died at') ? l.replace(/, \d+ m from here/, '').replace(/last (\d+) s/, (_, n) => `last ${Math.floor(n / 60)} min`) : l, old = new Set([...told.lines].map(gist));
  const out = lines.filter(l => all || /^(<|self|entities|events|- )/.test(l) || !old.has(gist(l)))
    .map(l => lost >= 3 && l.startsWith('self:') ? l.replace(/hp \d+\/20/, m => `${m} (${lost} less than at your last result)`) : l);
  // (a line left out has not changed: one that is no longer true has to be named)
  const kind = (l: string) => /^[^:.(\d]{3,70}/.exec(l)?.[0].trim() ?? l, now = new Set(lines.map(kind));
  const over = [...told.lines].filter(l => !/^(<|self|time|entities|events|inventory|- )/.test(l) && !l.includes('about (you are after them)') && !now.has(kind(l))).map(l => kind(l));
  if (over.length) out.splice(-1, 0, `no longer so: ${[...new Set(over)].join('; ')}`);
  told = { lines: new Set(lines), n: told.n + 1, hp };
  return out.join('\n');
}

async function join(input: any): Promise<Reply> {
  const name = String(input.name ?? cfg.name).trim();
  if (!/^\w{3,16}$/.test(name)) return { text: `invalid player name "${name}": 3-16 letters, digits or underscores`, isError: true };
  const host = String(input.host ?? cfg.host).trim(), port = Number(input.port ?? cfg.port), version = String(input.version ?? cfg.version).trim();
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return { text: `invalid server address ${host}:${input.port}`, isError: true };
  const where = `${host}:${port}`;
  // a server that is not on this machine is someone's world: builds are protected unless the caller says otherwise
  const protectBuilds = typeof input.protect_builds === 'boolean' ? input.protect_builds : cfg.protectBuilds ?? !isLocal(host);
  if (s) return s.name === name && s.where === where ? { text: `already on ${where} as ${name}\n${observation()}`, isError: false }
    : { text: `already on ${s.where} as ${s.name}; call leave first to join ${where} as ${name}`, isError: true };
  if (joining) return { text: 'a join is already in progress; wait for it to finish', isError: true };
  const events = new EventBus();
  let why = '', refused = () => {};   // what the server said while refusing us (being thrown out says more than the lost connection after it)
  events.on(e => { if (e.kind === 'disconnect' && (e.data?.kicked || !why.startsWith('kicked'))) why = e.text; if (e.data?.kicked) refused(); });
  const body = createBody({ ...cfg, host, port, version, protectBuilds }, name, events);
  const checked = reflexes();
  const result = await new Promise<'ok' | 'timeout' | 'refused' | 'cancelled'>(res => {
    const t = setTimeout(() => res('timeout'), 30_000);
    refused = () => { clearTimeout(t); res('refused'); };
    joining = { cancel: () => { clearTimeout(t); res('cancelled'); } };
    void body.ready.then(() => { clearTimeout(t); res('ok'); });
  });
  joining = null;
  if (result !== 'ok') {
    stopBody(body);
    return { text: result === 'cancelled' ? 'join cancelled; not in the world'
      : `could not join the Minecraft server at ${where} (version ${version}) as ${name}${result === 'timeout' ? ' within 30 s' : ''}${why ? `: ${why}` : ''} (is it up, does it run that version, is it in offline mode?)`, isError: true };
  }
  const trace = new Trace(name);
  const runner = new ActionRunner(body, new Memory(name), trace);
  const startedAt = Date.now();
  const arbiter = new Arbiter({
    on: cfg.reflexes, api: decision, bot: () => body.bot, runner, events, trace,
    observe: () => observe(body.bot, { events: [], startedAt, running: runner.describe() }),
    // nothing runs: the reaction is run now, and the client reads of it in its next observation
    react: r => {
      if (!(actions[r.tool] ?? REFLEX_ONLY[r.tool]) || acting || runner.busy || reflex || !s) return;
      reflex = react(s, r)
        .then(out => { events.emit('info', `reflex while you were idle: ${r.why} → ${out.text.split('\n')[0]}`); })
        .finally(() => { reflex = null; });
    },
  });
  void checked.then(text => { if (text.includes('DOES NOT ANSWER')) arbiter.apiFailed = 'at join'; });   // (so that it is told when it does)
  body.idle = () => !acting && !runner.busy;
  const watch = setInterval(() => { if (body.stopped) return clearInterval(watch); try { if (!acting || runner.busy) arbiter.guard(); } catch (err) { console.error('[guard]', err); } }, 100);
  // (a wait ends at what needs an answer; healing up, a pickup or a note of our own is no reason to stop waiting)
  events.on(e => {
    if (!['recovery', 'pickup', 'info'].includes(e.kind)) wake?.(e);
    if (e.kind === 'death') { diedUnseen = true; endErrand('you died'); }
    if (e.kind === 'disconnect') endErrand('the connection was lost');
  });
  const mine = s = { name, where, body, events, runner, trace, arbiter, startedAt };
  told = { lines: new Set(), n: 0, hp: 20 };
  await Promise.race([body.bot.waitForChunksToLoad(), sleep(6000)]).catch(() => {});   // (else the first look around sees nothing)
  const behind = await checked;
  if (s !== mine) return { text: 'join cancelled; not in the world', isError: true };
  return { text: `joined ${where} as ${name}${protectBuilds ? '; builds are protected: you cannot break blocks that are part of a build' : ''}\n${behind}\n${fullObservation()}`, isError: false };
}

function leave(): string {
  joining?.cancel();
  if (!s) return 'not in the world';
  const { name, where } = s;
  endErrand('leaving'); s.runner.interrupt('leaving'); wake?.(); stopBody(s.body); s = null; background = null;
  return `${name} left ${where}`;
}

const actions: Record<string, typeof RUN_JS> = { ...ACTION_TOOLS, ...(cfg.allowCode ? { run_js: RUN_JS } : {}) };
// (the reflexes' own move: never offered as a tool)
const REFLEX_ONLY: typeof actions = { block: { timeout: 8, run: block, def: { name: 'block', input_schema: { type: 'object' } } } as any,
  breathe: { timeout: 40, run: async (ctx: any) => { await surface(ctx); return `air ${ctx.bot.oxygenLevel}/20`; }, def: { name: 'breathe', input_schema: { type: 'object' } } } as any,
  out_of_lava: { timeout: 90, run: outOfLava, def: { name: 'out_of_lava', input_schema: { type: 'object' } } } as any };
// seconds an action may run where its usual limit would cut a large order short (40 ores, a long walk)
const LONGER: Record<string, number> = { collect: 900, go_to: 400, explore: 300 };
const WAIT = { type: 'boolean', description: 'false: return at once while it goes on' };
const tools = [
  ...Object.values(actions).map(t => ({ ...t.def, input_schema: { ...t.def.input_schema, properties: { ...(t.def.input_schema as any).properties, wait: WAIT } } })),
  ...VIEW_TOOLS.map(t => t.name !== 'wait' ? t : { ...t, description: `${t.description} With mob it ends the moment such a mob is within that many blocks: what is sent along to follow it (attack, shoot) is run at once.`,
    input_schema: { ...t.input_schema, properties: { ...(t.input_schema as any).properties, mob: { type: 'string', description: 'wait for a mob of this kind (cow, ender_dragon ...) or a player of this name to come near' }, within: { type: 'number', description: 'how near, in blocks (default 8)' } } } }),
  { name: 'join', description: `Log the player into a Minecraft server (${cfg.host}:${cfg.port} unless host/port say otherwise). Nothing else works before this. Call it once when you are about to play; the player stays in the world until leave.`, input_schema: { type: 'object', properties: {
    name: { type: 'string', description: `player name, 3-16 letters, digits or underscores (default ${cfg.name})` },
    host: { type: 'string', description: `server host (default ${cfg.host})` },
    port: { type: 'integer', description: `server port (default ${cfg.port})` },
    version: { type: 'string', description: `Minecraft version the server speaks, or "auto" to detect it (default ${cfg.version})` },
    protect_builds: { type: 'boolean', description: `never break a block of someone's build; ${cfg.protectBuilds == null ? 'on by default on any server that is not on this machine' : `${cfg.protectBuilds ? 'on' : 'off'} by default`}. Turn it off only when the owner of the world says so.` } } } },
  { name: 'read_skill', description: `Knowledge of the game and of these tools, by topic, learned from play. Read the one that fits before you begin something new:\n${loadSkills().map(k => `- ${k.name}: ${k.description}`).join('\n')}`,
    input_schema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } },
  { name: 'stop', description: 'Stop the action that is going on (one started with wait=false).', input_schema: { type: 'object', properties: {} } },
  { name: 'leave', description: 'Log the player out of the world. Call it when you are done playing.', input_schema: { type: 'object', properties: {} } },
  { name: 'observe', description: 'Current state: position, health, food, inventory, nearby resources and entities, what changed around you, and events (chat, damage) since the last call. Every other tool result ends with a short form of it (self, time, inventory, entities, events), without the survey of resources and structures.', input_schema: { type: 'object', properties: {} } },
].map(t => ({ name: t.name, description: t.description, inputSchema: t.input_schema }));

// the tools that only look, speak or wait
async function view(x: Session, name: string, input: any, asked: Asked = {}): Promise<string> {
  const bot = x.body.bot, me = bot.entity.position;
  switch (name) {
    case 'observe': return '';
    case 'say': return say(bot, String(input.text ?? ''));
    case 'find': {
      if (input.mob) {
        // every tracked entity of that type, however far (the observation lists only those within 32 m)
        const want = String(input.mob).toLowerCase();
        sought = { mob: want, at: Date.now(), fresh: true };
        const es = Object.values(bot.entities).filter((e: any) => e !== bot.entity && e.isValid !== false && String(e.name ?? '').toLowerCase() === want)
          .sort((a: any, b: any) => a.position.distanceTo(me) - b.position.distanceTo(me));
        if (!es.length) return `no ${want} among the entities the server is sending (those within ${Math.round(Math.max(0, ...Object.values(bot.entities).filter((e: any) => e.isValid !== false).map((e: any) => e.position.distanceTo(me)).filter(d => d < 200)))}m)`;
        return `${es.length} ${want}: ` + es.slice(0, 12).map((e: any) => {
          const baby = e.metadata?.[want === 'piglin' ? 17 : 16] === true ? ' baby' : '';
          return `${fmtPos(e.position.floored())} ${Math.round(e.position.distanceTo(me))}m ${dirTo(bot, e.position)}${baby}`;
        }).join('; ');
      }
      if (input.biome) return findBiome(bot, String(input.biome));
      const names = resolveBlockNames(bot, input.block);
      if (!names.length) return `unknown block ${input.block}`;
      const ids = new Set(names.map((n: string) => bot.registry.blocksByName[n].id));
      const fluid = names.length === 1 && ['water', 'lava'].includes(names[0]);
      const maxDistance = Math.min(input.max_distance ?? 128, 200);
      const ps = bot.findBlocks({ matching: (b: any) => ids.has(b.type), maxDistance, count: 400 });
      if (!ps.length) return `no ${input.block} in loaded chunks within ${maxDistance} blocks; ${toldOf(bot, names)}explore to load more. ${seenFrom(bot)}`;
      ps.sort((a, b) => a.distanceTo(me) - b.distanceTo(me));
      // (a spawner is known by what it spawns: the block's own data names the mob)
      const spawns = (p: InstanceType<typeof Vec3>) => {
        const data = JSON.stringify((bot.blockAt(p) as any)?.blockEntity ?? (bot.blockAt(p) as any)?.entity ?? '');
        const mob = [...data.matchAll(/minecraft:([a-z_]+)/g)].map(m => m[1]).find(n => n !== 'mob_spawner' && n !== 'spawner');
        return mob ? ` (spawns ${mob})` : '';
      };
      const describe = (p: InstanceType<typeof Vec3>) => `${fmtPos(p)} ${Math.round(p.distanceTo(me))}m ${dirTo(bot, p)}` + (names[0] === 'spawner' ? spawns(p) : '');
      // blocks that touch, or nearly, are one place (a vein, a pool, a tree): each place once, by its nearest block
      const places = (all: InstanceType<typeof Vec3>[], n = 8) => {
        const left = new Map(all.map(p => [`${p.x},${p.y},${p.z}`, p])), out: string[] = [];
        for (const p of all) {
          if (out.length >= n) break;
          if (!left.delete(`${p.x},${p.y},${p.z}`)) continue;
          let size = 1;
          for (const queue = [p]; queue.length;) {
            const q = queue.pop()!;
            for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 2; dy++) for (let dz = -2; dz <= 2; dz++) {
              const k = `${q.x + dx},${q.y + dy},${q.z + dz}`, r = left.get(k);
              if (r) { left.delete(k); size++; queue.push(r); }
            }
          }
          out.push(describe(p) + (size > 1 ? ` ×${size}` : ''));
        }
        return out.join('; ');
      };
      if (fluid) {
        let sources = ps.filter(p => bot.blockAt(p)?.metadata === 0);
        if (ps.length === 400 && !sources.length) sources = bot.findBlocks({ matching: (b: any) => ids.has(b.type) && b.metadata === 0, maxDistance, count: 8 });
        return (sources.length ? `nearest ${names[0]} sources: ` : `no ${names[0]} sources found, flowing only: `) + places(sources.length ? sources : ps);
      }
      if (names.every((n: string) => Object.hasOwn(CROP_MAX_AGE, n))) {
        const ripe = ps.filter(p => { const b = bot.blockAt(p); return b && ids.has(b.type) && isMatureCrop(b); });
        return `${ripe.length} ripe among ${ps.length} ${input.block} found. ${ripe.length ? 'nearest ripe' : 'nearest growing'}: ` + places(ripe.length ? ripe : ps);
      }
      return `${ps.length}${ps.length === 400 ? '+' : ''} ${input.block} found; nearest places (×blocks there): ${places(ps)}`;
    }
    case 'inspect': {
      const inv = bot.inventory.items().map(i => `${i.name}×${i.count}${i.durabilityUsed ? ` (worn ${i.durabilityUsed}/${i.maxDurability})` : ''}`).join(', ');
      const ents = Object.values(bot.entities).filter(e => e !== bot.entity && e.position.distanceTo(me) < 24 && e.name !== 'item')
        .map(e => `${e.username ?? e.name}${isHostile(e) ? ' [hostile]' : ''} ${Math.round(e.position.distanceTo(me))}m ${entityDirection(bot, e)} ${fmtPos(e.position)}${(e as any).health ? ` hp ${(e as any).health}` : ''}`);
      const around = ([[0, -1, 'N'], [1, 0, 'E'], [0, 1, 'S'], [-1, 0, 'W'], [0, 0, 'here']] as const).map(([dx, dz, n]) => {
        const col = [-1, 0, 1, 2].map(dy => bot.blockAt(me.offset(dx, dy, dz))?.name ?? '?');
        return `${n}: below ${col[0]}, feet ${col[1]}, head ${col[2]}, above ${col[3]}`;
      });
      return `inventory: ${inv || 'empty'}\nentities: ${ents.join('; ') || 'none'}\nblocks around: ${around.join(' | ')}\nlight: ${bot.blockAt(me)?.light ?? '?'} skylight: ${bot.blockAt(me)?.skyLight ?? '?'}`;
    }
    case 'look': {
      const f = me.floored();
      if (input.mode === 'layers') {
        if (!input.from || !input.to) return 'layers needs from and to';
        return layerView(bot, new Vec3(input.from.x, input.from.y, input.from.z), new Vec3(input.to.x, input.to.y, input.to.z));
      }
      const c = new Vec3(input.x ?? f.x, input.y ?? f.y, input.z ?? f.z);
      return input.mode === 'side' ? sideView(bot, c, input.axis === 'z' ? 'z' : 'x', input.radius ?? 12) : topView(bot, c, input.radius ?? 10);
    }
    case 'find_flat': { const f = me.floored(); return findFlat(bot, input.width ?? 7, input.length ?? 7, new Vec3(input.x ?? f.x, f.y, input.z ?? f.z), input.radius ?? 32); }
    case 'wait': {
      const wish = Math.min(Math.max(Number(input.seconds) || 5, 1), 600), secs = Math.min(wish, PATIENCE / 1000);
      const more = wish > secs ? ` of ${wish}s (one call cannot wait longer: call wait again)` : '';
      const until = input.until;
      if (until !== undefined && !['day', 'night', 'recovered'].includes(until)) throw new Error('until must be day, night or recovered');
      const reached = () => until === 'recovered' ? bot.health >= 20 : bot.time?.timeOfDay != null && daylightPhase(bot.time.timeOfDay) === until;
      if (until === 'recovered') {
        if (reached()) return 'already at full health';
        let meal: any = { ok: true };
        for (let i = 0; i < 8 && meal.ok && bot.food < 18 && !background; i++) meal = await runOnce(x, 'eat', {});
        if (bot.food < 18 && !background) throw new Error(`food is ${bot.food}: health comes back only from 18 on. ${meal.ok ? 'Eat more' : `Eating: ${meal.summary}`}`);
      } else if (until) {
        if (String(bot.game.dimension).replace('minecraft:', '') !== 'overworld') throw new Error('daylight waits require the overworld');
        if (reached()) return `already ${until}`;
      }
      // a place to run to if danger comes meanwhile: held until the client's next action
      const rt = /^\s*(-?\d+)[ ,]+(-?\d+)[ ,]+(-?\d+)\s*$/.exec(String(input.retreat ?? ''));
      if (input.retreat && !rt) throw new Error('retreat must be "x,y,z"');
      x.arbiter.retreat = rt ? { x: Number(rt[1]), y: Number(rt[2]), z: Number(rt[3]) } : null;
      const mob = input.mob ? String(input.mob).toLowerCase() : '', within = Number(input.within) || 8;
      const come = () => mob ? Object.values(bot.entities).filter((e: any) => e !== bot.entity && e.isValid !== false && (e.name === mob || e.username?.toLowerCase() === mob))
        .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0] : undefined;
      const near = () => { const e = come(); return !!e && e.position.distanceTo(bot.entity.position) <= within; };
      const where = () => { const e = come(); return e ? `${mob} ${Math.round(e.position.distanceTo(bot.entity.position))}m ${dirTo(bot, e.position)} at ${fmtPos(e.position.floored())}` : `no ${mob} in sight of the server`; };
      if (mob && near()) return `it is here: ${where()}`;
      // while an action goes on, its end is what there is to wait for (what must cut it short does so by itself)
      if (background) {
        const job = background;
        await Promise.race([job.end, sleep(secs * 1000), new Promise<void>(r => { asked.drop = r; })]);
        return job.done ? '' : `waited ${secs}s${more}; it is still going on`;
      }
      // (what is waited for is no reason to stop waiting for it: the mob on its way, the evening)
      const expected = (e?: BotEvent) => (!!mob && e?.kind === 'hostile_near' && e.data?.name === mob) || (!!until && e?.kind === 'time');
      if (x.events.pending(expected)) return 'something already happened (see observation)';
      // wakes on any event, and checks the awaited condition: the hour every 2 s, a mob on its way ten times a second
      const woke = await new Promise<BotEvent | null | undefined>(res => {
        const done = (v?: BotEvent | null) => { clearTimeout(t); clearInterval(poll); wake = null; res(v); };
        const t = setTimeout(() => done(null), secs * 1000);
        const poll = setInterval(() => { if ((until && reached()) || (mob && near())) done(null); }, mob ? 100 : 2000);
        wake = e => {
          if (expected(e)) return;
          if (e?.urgent || e?.kind === 'respawn') cutShortAt = Date.now();   // (what was sent along to follow the wait did not know of this)
          done(e);
        };
      });
      if (until && reached()) return until === 'recovered' ? 'health is full' : `it is now ${until}`;
      if (mob && near()) return `it is here: ${where()}`;
      if (woke !== null) return `woken early: ${woke?.text ?? 'see the observation'}${mob ? `; ${where()}` : ''}`;
      if (mob) return `waited ${secs}s${more}: ${where()}`;
      return until ? `waited ${secs}s${more} without reaching ${until}` : `waited ${secs}s${more}`;
    }
    default: throw new Error(`unknown tool ${name}`);
  }
}

// Work that can be taken up again where it was cut short, once the mob that stopped it is dealt with.
// Returns the call for what is left of it, or null.
const RESUMABLE = new Set(['go_to', 'collect', 'dig', 'explore', 'smelt', 'pickup', 'build', 'shoot', 'enter_portal']);
function remainder(name: string, input: any, summary: string): any | null {
  if (!RESUMABLE.has(name)) return null;
  if (name === 'explore') return null;               // (a heading from here is another place)
  const key = name === 'shoot' ? 'shots' : 'count';
  if (!['collect', 'smelt', 'shoot'].includes(name)) return input;
  const m = /(\d+)\/(\d+) (?:collected|done|arrows)/.exec(summary);
  if (!m) return input;
  const left = Number(m[2]) - Number(m[1]);
  return left > 0 ? { ...input, [key]: left } : null;
}

// One run of an action. What the reflexes noted when they cut it belongs to this run alone: left lying, it would keep
// them silent through all that follows.
async function runOnce(x: Session, name: string, input: any, seconds?: number) {
  const tool = actions[name] ?? REFLEX_ONLY[name];
  x.arbiter.cutBy = ''; x.arbiter.pendingReaction = null;
  const out = await x.runner.run(name, input, ctx => tool.run(ctx, input), (seconds ?? tool.timeout) * 1000);
  const reaction = x.arbiter.pendingReaction as Reflex | null, by = x.arbiter.cutBy;
  x.arbiter.pendingReaction = null;
  return { ...out, reaction, by };
}

// What a player does without thinking about it, before the next piece of work: eat when it is time, put armour on.
const NO_UPKEEP = new Set(['eat', 'equip', 'attack', 'move_away', 'shoot', 'sleep', 'enter_portal', 'use_item', 'build', 'cover_walk', 'drop', 'give']);
async function upkeep(x: Session, name: string): Promise<string> {
  const bot = x.body.bot;
  if (!cfg.reflexes || NO_UPKEEP.has(name) || bot.health <= 0 || (bot.entity as any)?.isInWater || Object.values(bot.entities).some(e => e !== bot.entity && isHostile(e) && e.position.distanceTo(bot.entity.position) < 10)) return '';
  const done: string[] = [];
  const run = async (tool: string, args: any) => { if (errand?.over) return; const o = await runOnce(x, tool, args); if (o.ok) done.push(o.summary); };
  if (!bot.inventory.slots[45] && bot.inventory.items().some(i => i.name === 'shield')) await run('equip', { item: 'shield' });
  if (armorToWear(bot)) await run('equip', { item: 'armor' });
  if ((bot.food <= 13 || (bot.food < 18 && bot.health < 15)) && bestFood(bot)) await run('eat', {});
  return done.length ? `first: ${done.join('; ')}\n` : '';
}

// The action under way. The client may not be waiting for it (wait=false): then it goes on while the client thinks
// about what comes next.
type Job = { name: string; done: boolean; ok: boolean; cut?: boolean; text: string; end: Promise<void> };
let background: Job | null = null;
// A client gives up on a call after some time (some after 60 s) and then knows nothing of what goes on: before that
// it is told how far the work is, and the work goes on as one that was not waited for.
const PATIENCE = cfg.callSeconds * 1000;
// done whenever it is asked for: it depends neither on the place nor on what went before, and is wanted most after a hit
const ANYTIME = new Set(['eat', 'equip']);
// what became of it, once: told with whatever call comes next
function settled(): { text: string; ok: boolean; name: string } | null {
  if (!background?.done) return null;
  const j = background; background = null;
  return { name: j.name, ok: j.ok, text: `the ${j.name} you started: ${j.text}\n` };
}

type Reflex = { tool: string; input: any; why: string };
// (what cuts a reaction short is answered as well: running from a creeper that begins to swell, the shield goes up)
const react = async (x: Session, r: Reflex) => {
  for (let i = 0; ; i++) {
    if (r.tool === 'move_away' && r.input?.from) fled.add(r.input.from);
    const o = await runOnce(x, r.tool, r.input);
    if (!o.reaction || i >= 3 || s !== x || x.body.bot.health <= 0) return o;
    r = o.reaction;
  }
};
// What the errand under way was driven off by: with that still about, going on would lead straight back to it, and
// what to do about it is for the client to think over.
const fled = new Set<string>();
const drivenOff = (bot: any) => Object.values(bot.entities).some((e: any) => fled.has(e.name) && e.isValid !== false && e.position.distanceTo(bot.entity.position) < 24);

// The client takes seconds to answer a result, and the world goes on meanwhile. So it gets none in the middle of
// things: what presses is dealt with first (a mob in reach, a shot in the air, fire, a wound that will not close, a
// fall), until the player stands safe, for ten seconds at most.
async function settle(x: Session): Promise<string> {
  const bot = x.body.bot, until = Date.now() + 10_000;
  let text = '', failed = '';
  while (s === x && !errand?.over && bot.entity && bot.health > 0 && Date.now() < until) {
    const r = x.arbiter.need();
    if (r && r.why !== failed) {
      const o = await react(x, r);
      text += `\nthen, before anything else: ${r.why} → ${o.text.split('\n')[0]}`;
      failed = o.ok ? '' : r.why;
    } else if (!bot.entity.onGround && bot.entity.velocity.y < -0.2 && !(bot.entity as any).isInWater && !(bot.entity as any).isInLava) await sleep(50);
    else break;
  }
  return text;
}

// One action from start to end: what a player does first without thinking, the action itself, and the reflexes that
// cut into it, after which it is taken up again.
async function perform(x: Session, name: string, input: any): Promise<{ ok: boolean; interrupted?: string; text: string }> {
  const a = actions[name], bot = x.body.bot, mine = errand = { over: '' }, spot = standsAt(bot), dim = bot.game.dimension;
  acting = true;
  fled.clear(); x.arbiter.forClient = false;
  if (name === 'attack' && bot.registry.entitiesByName[String(input.target).toLowerCase()]) sought = { mob: String(input.target).toLowerCase(), at: Date.now(), fresh: false };
  try {
    let args = input, text = await upkeep(x, name), out: Awaited<ReturnType<typeof runOnce>> | undefined;
    for (let round = 0; !mine.over; round++) {
      out = await runOnce(x, name, args, LONGER[name] ?? a.timeout);
      text += out.text;
      const r = out.reaction;
      if (s !== x || mine.over || bot.health <= 0) break;
      const o = r ? await react(x, r) : null;   // (it may also have been noted when the work was just done)
      if (o) text += `\nreflex: ${r!.why} → ${o.text}`;
      const after = await settle(x);
      text += after;
      // What cut into the errand is over and the player is well: on with it. (a shot taken on the shield is no reason
      // to stop at all; what somebody said, or nightfall, is for the client to answer)
      const well = o?.ok && r!.tool === 'block' && !after ? bot.health >= 5 && round < 12
        : bot.health >= 12 && round < 4 && !Object.values(bot.entities).some(e => e !== bot.entity && isHostile(e) && e.position.distanceTo(bot.entity.position) < 8 && !entityDirection(bot, e).includes('blocked'));
      // (in another world the same coordinates are another place; and who has just been walled in has reason to stay)
      const elsewhere = bot.game.dimension !== dim || /closed the openings/.test(`${o?.text}${after}`);
      const rest = out.interrupted && /^(hurt|hostile_near|incoming)$/.test(out.by) && !x.arbiter.forClient && well && !elsewhere && !drivenOff(bot) ? remainder(name, args, out.summary) : null;
      if (!rest || s !== x || mine.over) break;
      args = rest;
      // (what is done from one spot goes on from that spot: a fight may have led away from it)
      if (args.stay && !standsAt(bot).equals(spot) && !(await runOnce(x, 'go_to', { ...spot, range: 0 })).ok) break;
      text += `\ntaking up ${name} again${args === input ? '' : ` (${args.count ?? args.shots} to go)`}: `;
    }
    diedUnseen = false;   // (a death during the action is in its own result)
    if (mine.over && !(out?.interrupted ?? '').includes(mine.over)) text += `${text ? '\n' : ''}INTERRUPTED: ${mine.over}`;
    return { ok: !!out?.ok && !mine.over, interrupted: mine.over || out?.interrupted, text };
  } finally { acting = false; if (errand === mine) errand = null; }
}

// A call as it was asked for: one that is taken back while it still waits for its turn is not begun.
type Asked = { name?: string; cancelled?: boolean; job?: Job; drop?: () => void };
async function call(name: string, input: any, asked: Asked = {}): Promise<Reply> {
  const a = actions[name];
  if (wrong) return { text: wrong, isError: true };
  try {
    if (name === 'join') return await join(input);
    if (name === 'leave') return { text: leave(), isError: false };
    if (name === 'read_skill') {
      const all = loadSkills(), k = all.find(k => k.name === input.name);
      return { text: k?.body ?? `no skill named ${input.name}; there are: ${all.map(k => k.name).join(', ')}`, isError: !k };
    }
    if (!s) return { text: NOT_JOINED, isError: true };
    // The connection was lost: the body joins again by itself, which takes some seconds. Nothing can be done or seen before.
    for (const until = Date.now() + 20_000; s && !s.body.online && Date.now() < until;) await sleep(100);
    if (!s) return { text: NOT_JOINED, isError: true };
    if (!s.body.online) return { text: 'NOT RUN: the connection to the server is lost; the player joins again by itself as soon as the server answers. Try again in a while', isError: true };
    const mine = s, { runner, trace } = mine;
    // an action that outlives leave reports without an observation: its body is gone
    const withObs = (text: string) => s === mine ? `${text}${text ? '\n' : ''}${observation(mine)}` : text;
    // (a plan is reckoned from the bag alone: it need not wait for the action under way)
    if (name === 'craft' && input?.dry_run && background && !background.done) return { text: withObs(await a.run({ bot: mine.body.bot, body: mine.body, memory: (runner as any).memory, signal: new AbortController().signal, check() {}, progress() {} } as any, input)), isError: false };
    if (a) {
      const behind = background;   // (what it was sent to follow, whoever reads the result of that)
      const arrived = Date.now(), left = () => sleep(Math.max(0, arrived + PATIENCE - Date.now()));
      // One after the other: nothing replaces the action under way, sent along with it or later.
      // A reaction under way began after the client's last look: it is brought to its end first (five seconds at most:
      // one that goes nowhere must not hold up the call that would get the player out).
      for (;;) {   // (looked at anew after every wait: another call may have begun meanwhile)
        if (background && !background.done && Date.now() < arrived + PATIENCE) await Promise.race([background.end, left()]);
        else if (reflex) { await Promise.race([reflex, sleep(5000)]); if (reflex) { runner.interrupt(`a ${name} call from the client`); await reflex; } }
        else break;
      }
      if (asked.cancelled || s !== mine) return { text: 'NOT RUN: cancelled by the client', isError: true };
      // (the one before has the body: begun now, this one would push it aside)
      if (background && !background.done) return { text: withObs(`NOT RUN: the ${background.name} is still going on (${runner.describe() ?? 'at its end'}). Call wait to see its end, then send this ${name} again; or stop it first`), isError: true };
      // A call sent before the client knew of its death was meant for where the player died, not for where it
      // woke up: it is not run (a walk "back" from the bed would leave the shelter for a place a world away).
      if (diedUnseen) { diedUnseen = false; cutShortAt = Date.now(); return { text: withObs(`NOT RUN: you died and respawned before this ${name} call arrived; it was meant for where you were`), isError: true }; }
      // Calls sent together arrive one right after the other: one that follows an interruption at once was
      // written before the client could read of it (hurt, a mob close by), so it is not run either. (by when it arrived:
      // it may have waited since for a reflex to end)
      if (arrived - cutShortAt < 800 && !ANYTIME.has(name)) { cutShortAt = Date.now(); return { text: withObs(`NOT RUN: the action before this ${name} call was interrupted, and this call was sent before you could see why`), isError: true }; }
      // (what was to follow an action started with wait=false follows only if that went well)
      const before = settled() ?? (behind?.done ? { ...behind, text: '' } : null), first = before?.text ?? '';
      if (before && !before.ok && !ANYTIME.has(name)) { cutShortAt = Date.now(); return { text: withObs(`${first}NOT RUN: this ${name} call was to follow the ${before.name}, which did not succeed`), isError: true }; }
      mine.arbiter.retreat = null;
      const { wait, ...args } = input ?? {};
      const job: Job = { name, done: false, ok: false, text: '', end: Promise.resolve() };
      job.end = perform(mine, name, args).then(o => { job.ok = o.ok; job.cut = !!o.interrupted; job.text = o.text; }, err => { job.text = `error: ${err?.message ?? err}`; }).finally(() => { job.done = true; wake?.(); });
      background = asked.job = job;
      await Promise.race([job.end, wait === false ? sleep(400) : left()]);   // (what fails at once is told at once)
      if (job.done) {
        background = null;
        if (job.cut) cutShortAt = Date.now();
        return { text: withObs(first + job.text), isError: !job.ok && !job.cut };
      }
      return { text: withObs(`${first}${wait === false ? `STARTED ${name}: it goes on while you think.` : `STILL GOING ON after ${Math.round((Date.now() - arrived) / 1000)}s: ${runner.describe() ?? name}.`} Your next action call waits for its end and is run only if it succeeded; wait ends when it does; stop ends it now.`), isError: false };
    }
    diedUnseen = false;   // a view carries the observation, with the death in it
    if (name === 'stop') { if (background || runner.busy) { endErrand('stopped by the client'); runner.interrupt('stopped by the client'); await background?.end; } else return { text: withObs('nothing is running'), isError: false }; }
    const text = name === 'stop' ? '' : await view(mine, name, input, asked);
    if (asked.cancelled) return { text: 'cancelled', isError: true };   // (nobody reads this: what there is to tell waits for the next call)
    const before = settled()?.text ?? '';
    trace.write('mcp_tool', { name, input });
    return { text: name === 'observe' && s === mine ? before + fullObservation(mine) : withObs(before + text), isError: false };
  } catch (err: any) {
    return { text: `error: ${err?.message ?? err}`, isError: true };
  }
}

// --- MCP over stdio: one JSON-RPC message per line ---
const send = (m: unknown) => process.stdout.write(JSON.stringify(m) + '\n');
const inflight = new Map<string | number, Asked>();   // by request id
async function handle(m: any) {
  const reply = (result: unknown) => m.id != null && send({ jsonrpc: '2.0', id: m.id, result });
  switch (m.method) {
    case 'initialize': return reply({ protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'mineflayer-mcp', version: VERSION },
      instructions: `Controls one player in a Minecraft survival world. The player is not in the world until you call join; call leave when done. Every tool result ends with a short <observation> (self, time, inventory, entities, events); a line that is left out has not changed since the last result. Call observe for the full one with resources and structures nearby. World actions run until done and return OK / FAILED / INTERRUPTED; an action is interrupted when the player is hurt or someone speaks. ${cfg.reflexes ? 'The body defends itself, eats and leaves fire by itself where it must, and takes up the interrupted action again when the danger is over: the result tells it.' : 'The body does not defend itself: fight, flee and eat with the tools.'} An action longer than a client may wait returns STILL GOING ON and goes on by itself. read_skill holds know-how about fighting, the Nether, building, farming and more: read the one that fits before something new or dangerous. The world does not stand still while you think: with wait=false an action (a walk, collecting, smelting, digging) starts and returns at once, so that you can look around and decide the next step meanwhile; the next action call then waits for its end, tells its result, and runs only if it succeeded. Coordinates: +x east, -z north, +y up.` });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools });
    case 'tools/call': {
      const name = m.params?.name;
      if (!tools.some(t => t.name === name)) return m.id != null && send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: `unknown tool ${name}` } });
      const asked: Asked = { name };
      inflight.set(m.id, asked);
      const r = await call(name, m.params?.arguments ?? {}, asked);
      inflight.delete(m.id);
      return reply({ content: [{ type: 'text', text: r.text }], isError: r.isError });
    }
    case 'notifications/cancelled': {
      const q = inflight.get(m.params?.requestId);
      if (!q) return;
      q.cancelled = true;
      if (q.job && !q.job.done && background === q.job) { endErrand('cancelled by the client'); s?.runner.interrupt('cancelled by the client'); }
      if (q.name === 'wait') { wake?.(); q.drop?.(); }
      if (q.name === 'join') joining?.cancel();
      return;
    }
    default: if (m.id != null) send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `method not found: ${m.method}` } });
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d: string) => {
  buf += d;
  for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let m: any;
    try { m = JSON.parse(line); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); continue; }
    void handle(m).catch(err => m.id != null && send({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: String(err?.message ?? err) } }));
  }
});
process.stdin.on('end', () => { leave(); setTimeout(() => process.exit(0), 300); });
