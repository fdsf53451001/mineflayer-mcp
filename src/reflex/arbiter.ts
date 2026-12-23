import type { Bot } from 'mineflayer';
import type { BotEvent, EventBus } from '../body/events.ts';
import type { ActionRunner } from '../actions/runtime.ts';
import { clouds, isHostile } from '../perception/world.ts';
import { bestFood } from '../perception/food.ts';
import { entityDirection } from '../perception/observe.ts';
import { enclosureHint } from '../perception/room.ts';
import { breakOff, canGetUp, closingIn, inescapable, MELEE, shotsAt, shutInWith } from '../actions/life.ts';
import { SHOOTER, headUnderWater } from '../actions/movement.ts';
import { clip, log, type Trace } from '../util/log.ts';
import { questions, type DecisionApi } from './decision.ts';

// What the player does without being told. Its client takes seconds between two calls, and a mob lands a blow a second:
// so what presses is answered here, and the client reads of it in its next result. Two ways lead here. guard() looks ten
// times a second at what is upon the player: there is no question in that, and no time for one. onEvent() takes what has
// just happened: whether it is worth stopping for, and what to do about it, is put to the decision API (decision.ts).
// Where none is set up, or it does not answer in time, judge() decides by rules.

export interface Reaction { tool: string; input: any; why: string }
const FOR_CLIENT = 'for the client';
type Verdict = { stop: boolean; reaction: Reaction | null; hand?: boolean };   // hand: over to the client, who has to say how it goes on

// what a player with a sword, some armour and good health deals with in passing, without giving up the errand
const ROUTINE = /^(zombie|husk|zombie_villager|skeleton|stray|bogged|spider|cave_spider|silverfish|slime)$/;
export function routineFight(bot: Bot, mob: string): boolean {
  const armed = bot.inventory.items().some(i => /_(sword|axe)$/.test(i.name)) || /_(sword|axe)$/.test(bot.heldItem?.name ?? '');
  const armor = [5, 6, 7, 8].filter(i => bot.inventory.slots[i]).length;
  const near = Object.values(bot.entities).filter(x => x !== bot.entity && isHostile(x) && x.position.distanceTo(bot.entity.position) < 12).length;
  return armed && ROUTINE.test(mob) && bot.health >= (armor >= 3 ? 10 : 14) && near <= (armor >= 3 ? 3 : 1);
}

// How many that shoot have the player in sight.
const shooters = (bot: Bot) => Object.values(bot.entities).filter(e => SHOOTER.test(e.name ?? '') && e.isValid !== false && e.position.distanceTo(bot.entity.position) < 24 && !entityDirection(bot, e).includes('blocked'))
  .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position));

export class Arbiter {
  pendingReaction: Reaction | null = null;
  cutBy = '';   // the kind of event the running action was last stopped for
  forClient = false;   // something happened meanwhile that the client has to answer: the errand is not taken up again
  // where the client has said to run when danger comes while it waits (else: some steps away from the spot)
  retreat: { x: number; y: number; z: number } | null = null;
  // damage of the last 5 s: one hit and a steady drain read differently
  private blows: { at: number; amount: number }[] = [];
  private get hits() { const now = Date.now(); return this.blows = (this.blows ?? []).filter(h => now - h.at < 5000); }
  private set hits(v) { this.blows = v; }
  private reacted = 0;
  private asking = false;
  private lastAsk = new Map<string, number>();
  private deaths = 0;
  private api: DecisionApi | null;
  apiFailed = '';                          // what it last failed with: told once, until it answers again
  private on: boolean;
  bot: () => Bot;
  runner: ActionRunner;
  trace: Trace;
  observe: () => string;                   // the state the decision API is told
  react: (r: Reaction) => void;            // runs a reaction at once, while no action goes on
  private tell: (text: string) => void;

  // on = false: the player defends itself against nothing; an action is still stopped when it is hurt or spoken to.
  constructor(o: { on: boolean; api: DecisionApi | null; bot: () => Bot; runner: ActionRunner; events: EventBus; trace: Trace; observe: () => string; react: (r: Reaction) => void }) {
    this.on = o.on; this.api = o.api; this.bot = o.bot; this.runner = o.runner; this.trace = o.trace; this.observe = o.observe; this.react = o.react;
    this.tell = text => { log(o.bot().username, text); o.events.emit('info', text); };
    o.events.on(e => { void this.onEvent(e); });
  }

  private async onEvent(e: BotEvent) {
    if (e.kind === 'death') { this.deaths++; this.runner.interrupt('you died'); return; }
    if (this.runner.current?.name === 'out_of_lava') return;   // (nothing matters more)
    // (walling oneself in is the answer to whatever is hitting: stopped at each hit it never gets done)
    if (this.sheltering() && !(e.kind === 'incoming' && /^(lava|creeper)$/.test(e.data?.name)) && e.kind !== 'drowning' && e.kind !== 'chat') return;
    if (e.kind === 'hurt') this.hits = [...this.hits, { at: Date.now(), amount: Number(e.data?.amount) || 0 }];
    if (e.kind === 'incoming') { if (this.on) this.incoming(e); return; }
    if (this.pendingReaction) return;             // (out of the lava first: what is about to be done is not put off for another blow)
    if (!e.urgent || e.kind === 'time') return;   // (the client reads of the evening with its next result)
    if (e.kind === 'chat' && !this.spokenTo(e)) return;
    if (this.runner.busy ? this.goesOn(e) : !/^(hurt|hostile_near)$/.test(e.kind)) return;
    if (!this.on) {   // (a fight or a way out the client has chosen is its answer to the blows)
      if (this.runner.busy && (/^(chat|drowning)$/.test(e.kind) || (e.kind === 'hurt' && !/^(attack|move_away)$/.test(this.runner.current?.name ?? '')))) this.interrupt({ kind: FOR_CLIENT, text: e.text }, null);
      return;
    }
    if (!this.api || this.api.resting) return this.carryOut(e, this.judge(e));
    // One question at a time, and the same kind of event at most every 4 s (damage every second: a steady drain kills
    // within a few). Each kind of mob has its own clock: a zombie walking up must not hide the creeper behind it.
    const clock = !this.runner.busy ? 'idle' : e.kind === 'hostile_near' ? `${e.kind}:${e.data?.name}` : e.kind;
    if (this.asking || Date.now() - (this.lastAsk.get(clock) ?? 0) < (clock === 'idle' || e.kind === 'hurt' ? 1000 : 4000))
      return e.kind === 'hurt' ? undefined : this.carryOut(e, this.judge(e));   // (another blow comes soon enough; what is told only once is not lost)
    this.asking = true; this.lastAsk.set(clock, Date.now());
    const action = this.runner.current, deaths = this.deaths, runs = this.runner.runs;
    try {
      const verdict = await this.ask(e);
      // (what was asked about is over: the answer is about something else)
      if (action ? this.runner.current !== action || action.ac.signal.aborted : this.runner.busy || runs !== this.runner.runs || deaths !== this.deaths) return;
      this.carryOut(e, verdict);
    } finally { this.asking = false; }
  }

  private carryOut(e: BotEvent, { stop, reaction, hand }: Verdict) {
    const bot = this.bot();
    if (!stop || (e.kind === 'hurt' && reaction && Date.now() - this.reacted < 1000)) return;   // (blow after blow is answered once a second)
    if (reaction) this.reacted = Date.now();
    this.trace.write('reflex', { event: e.text, running: this.runner.describe() ?? 'none', reaction: reaction?.why });
    if (this.runner.busy) this.interrupt(hand && !reaction ? { kind: FOR_CLIENT, text: e.text } : e, reaction);
    else if (reaction && bot.entity && bot.health > 0) this.react(reaction);
  }

  // Meant for the player: its name is in it, it was whispered, or there is nobody else on the server to talk to.
  private spokenTo(e: BotEvent) { return !!e.data?.addressed || Object.keys(this.bot().players ?? {}).length <= 2; }

  // A fireball, a swelling creeper, lava: there is no time to lose.
  private incoming(e: BotEvent) {
    const what = String(e.data?.name ?? 'fireball'), name = this.runner.current?.name;
    const shield = [...this.bot().inventory.items(), this.bot().inventory.slots[45]].some(i => i?.name === 'shield');
    if (/^(creeper|fireball)$/.test(what) && name === 'attack' && shield) return;   // (the fight itself puts the shield up)
    const leave: Reaction = what === 'lava' ? { tool: 'out_of_lava', input: {}, why: 'get out of the lava' }
      : shield && /^(creeper|fireball)$/.test(what) ? { tool: 'block', input: {}, why: `shield up against the ${what}` }
      : what === 'creeper' ? { tool: 'move_away', input: { from: 'creeper', distance: 14 }, why: 'get away from the creeper' }
      : this.retreat ? { tool: 'go_to', input: { ...this.retreat, range: 0 }, why: `to the retreat, out of the way of the ${what}` }
      : { tool: 'move_away', input: { distance: 12 }, why: `get out of the way of the ${what}` };
    // (from a creeper that is swelling nobody gets away any more: with a shield it is faced)
    if (what !== 'lava' && ((name === 'move_away' && !(what === 'creeper' && shield)) || name === 'block' || (name === 'go_to' && what !== 'creeper'))) return;
    if (this.runner.busy) this.interrupt(e, leave); else this.react(leave);
  }

  // What is no reason to stop the action under way: it answers the event itself, or is worth more than what it would be put off for.
  private goesOn(e: BotEvent): boolean {
    const bot = this.bot(), current = this.runner.current, doing = current?.name ?? '', status = current?.status ?? '';
    if (!current) return false;
    if (/swimming up for air$/.test(status) && (e.kind === 'drowning' || e.kind === 'low_health' || (e.kind === 'hurt' && bot.oxygenLevel < 1))) return true;
    // (a second more and the player is out of their reach; nor is a fight's own retreat stopped by what it retreats from)
    if (/^(getting up|getting out of|moving away|taking cover|entering|walking straight into)/.test(status) && /^(hurt|low_health|hostile_near)$/.test(e.kind)) return true;
    // (a fight deals with whatever else walks up to it, nearest first)
    if (e.kind !== 'hurt') return e.kind === 'hostile_near' && doing === 'attack' && MELEE.test(String(e.data?.name)) && bot.health > 8;
    // (getting away is the answer to any damage: stopping it at every tick of fire or of a damaging cloud keeps the
    // player standing in it)
    if (doing === 'move_away') return !(bot.oxygenLevel <= 0) && !(bot.entity as any).isInLava;
    const sum = this.hits.reduce((n, h) => n + h.amount, 0), hp = Number(e.data?.hp);
    if (doing === 'attack' && e.data?.source && hp > 10 && sum <= 5) return true;
    // (good armour turns a flame or a weak blow into a scratch: with plenty of health left it stops no errand)
    if (hp > 12 && Number(e.data?.amount) < 1 && !(bot.entity as any).isInLava && sum < 2) return true;
    // (a walk the client set off on while the blows were already falling is its answer to them)
    return doing === 'go_to' && this.hits.some(h => h.at < current.started && current.started - h.at < 6000);
  }

  // By rules: does it stop what goes on, and what is done about it at once? What is within reach of a sword is left to
  // guard(), and so is air.
  private judge(e: BotEvent): Verdict {
    const bot = this.bot(), idle = !this.runner.busy, nothing = { stop: false, reaction: null };
    // (its fuse is shorter than the client's next call. An errand goes on until the creeper begins to swell)
    if (e.kind === 'hostile_near') return idle && e.data?.name === 'creeper' ? { stop: true, reaction: { tool: 'move_away', input: { from: 'creeper', distance: 14 }, why: 'get away from the creeper' } } : nothing;
    if (e.kind === 'chat') return { stop: true, reaction: null };
    if (e.kind === 'low_health' || e.kind === 'hunger')   // (a fight breaks itself off when it goes badly; a way out is a way out)
      return { stop: !/^(attack|move_away|block|eat|go_to|enter_portal|cover_walk|sail)$/.test(this.runner.current?.name ?? ''), reaction: null };
    if (e.kind !== 'hurt') return nothing;
    const by = String(e.data?.source ?? ''), cause = String(e.data?.cause ?? ''), again = this.hits.length >= 2;
    // from the place itself or from who knows where: off this spot
    const leave: Reaction = this.retreat ? { tool: 'go_to', input: { ...this.retreat, range: 0 }, why: 'leave the spot for the retreat' }
      : { tool: 'move_away', input: { ...(clouds(bot).some(c => c.edge < 8) ? { from: 'area_effect_cloud' } : {}), distance: 10 }, why: 'leave the spot' };
    if (!by) {
      if (/^(fall damage|drowning|starving)/.test(cause)) return nothing;
      if (/^your head is inside/.test(cause)) return { stop: again, reaction: null, hand: true };   // (what to dig is for the client to say)
      return { stop: again || !/^touching/.test(cause), reaction: leave };              // (off a cactus or a fire the body steps by itself)
    }
    // (a fight the client has ordered breaks itself off when it goes badly; a duel with the bow is won by shooting)
    const { name: doing, args } = this.runner.current ?? { name: '', args: {} };
    if ((doing === 'attack' || (doing === 'shoot' && bot.health > 12)) && (args.target === by || args.target === 'hostile' || by === 'player')) return nothing;
    if (by === 'player') return { stop: true, reaction: null, hand: true };              // (whether that is a fight or a joke, too)
    if (inescapable({ name: by }) || closingIn(bot, 5).some(x => x.name === by)) return nothing;
    // (the next volley is already on its way; one arrow in good health stops no errand)
    if (SHOOTER.test(by)) return { stop: idle || again || bot.health <= 12, reaction: { tool: 'move_away', input: { from: by, distance: 16 }, why: `into cover from the ${by}` } };
    // blow after blow from something guard() does not take up: a phantom, a wolf, a dragon's wings
    return { stop: again, reaction: MELEE.test(by) ? leave : { tool: 'move_away', input: { from: by, distance: 16 }, why: `get away from the ${by}` } };
  }

  private options(): Record<string, { desc: string; reaction?: Reaction }> {
    const bot = this.bot();
    const o: Record<string, { desc: string; reaction?: Reaction }> = {
      continue: { desc: 'keep doing the current action; the event does not matter enough' },
      replan: { desc: 'stop and let the one who plans think about the new situation' },
    };
    const me = bot.entity.position;
    // (only what it can see: a mob behind a wall is no fight to walk out to, and nothing to dig away from)
    const eyes = me.offset(0, 1.62, 0);
    const seen = (x: any) => { const to = x.position.offset(0, (x.height ?? 1.8) * 0.5, 0), dir = to.minus(eyes), len = dir.norm();
      const hit = len < 0.1 ? null : bot.world.raycast(eyes, dir.scaled(1 / len), len); return !hit; };
    const hostiles = Object.values(bot.entities).filter(x => x !== bot.entity && isHostile(x) && x.position.distanceTo(me) < 12 && seen(x))
      .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me));
    const kinds = new Set<string>();
    for (const h of hostiles) {   // the nearest of each kind, three kinds at most
      if (kinds.has(h.name!) || kinds.size >= 3) continue;
      kinds.add(h.name!);
      const weapon = bot.inventory.items().find(i => i.name.endsWith('_sword') || i.name.endsWith('_axe'))?.name ?? 'fists';
      o[`fight_${h.name}`] = { desc: `fight the ${h.name} ${Math.round(h.position.distanceTo(me))}m away (weapon: ${weapon})`, reaction: { tool: 'attack', input: { target: 'hostile', within: 8, count: 20 }, why: `fight ${h.name}` } };
      if (!inescapable(h)) o[`flee_${h.name}`] = { desc: `run 16 blocks away from the ${h.name}`, reaction: { tool: 'move_away', input: { from: h.name, distance: 16 }, why: `flee ${h.name}` } };
    }
    // for what no fight answers: fire, a damaging cloud, arrows from out of reach
    const cloud = Object.values(bot.entities).some(x => x.name === 'area_effect_cloud' && x.position.distanceTo(me) < 12);
    o.leave = { desc: 'leave this spot: walk about 10 blocks away from where it stands (the damage comes from the place itself or from something out of reach)',
      reaction: this.retreat ? { tool: 'go_to', input: { ...this.retreat, range: 0 }, why: 'leave the spot for the retreat' }
        : { tool: 'move_away', input: { ...(cloud ? { from: 'area_effect_cloud' } : {}), distance: 10 }, why: 'leave the spot' } };
    const food = bestFood(bot)?.name;
    if (food && bot.food < 20) o.eat = { desc: `eat ${food} (food ${bot.food}/20)`, reaction: { tool: 'eat', input: { item: food }, why: `eat ${food}` } };
    return o;
  }

  // By the decision API: the same question, with what the player sees. What fails is decided by the rules.
  private async ask(e: BotEvent): Promise<Verdict> {
    const opts = this.options(), idle = !this.runner.busy, bot = this.bot();
    let stop: number, choice: string, sure: number;
    try {
      const { answers, ms } = await this.api!.ask({
        event: e.text, current_action: this.runner.describe() ?? 'none',
        health: `${Math.round(bot.health)}/20, lost ${Math.round(this.hits.reduce((n, h) => n + h.amount, 0))} in the last 5 s over ${this.hits.length} hit(s)`,
        observation: clip(this.observe(), 3000),
      }, questions(Object.fromEntries(Object.entries(opts).map(([k, o]) => [k, o.desc]))));
      stop = answers.stop.noul!; choice = answers.react.choice!; sure = answers.react.probabilities?.[choice] ?? 0;
      this.trace.write('decision', { event: e.text, running: this.runner.describe() ?? 'none', stop, choice, sure, ms });
      if (this.apiFailed) { this.apiFailed = ''; this.tell('the decision API answers again'); }
    } catch (err: any) {
      const why = String(err?.message ?? err);
      this.trace.write('decision', { event: e.text, running: this.runner.describe() ?? 'none', failed: why });
      if (!this.apiFailed) this.tell(`the decision API (${this.api!.model} at ${this.api!.at}) does not answer: ${why}. The reflexes go by rules until it does`);
      this.apiFailed = why;
      return this.judge(e);
    }
    // Only what cannot make things worse is done on its word: stepping away, eating, hitting back at the mob that has
    // just hit (standing still only loses that fight), and a fight a player deals with in passing. Whether to begin
    // any other fight is for the client to say.
    const by = e.kind === 'hurt' ? String(e.data?.source ?? '') : '', me = bot.entity.position;
    const own = /^(leave|eat|flee_.*)$/.test(choice) || (choice.startsWith('fight_') && ((by !== 'creeper' && choice === `fight_${by}`) || routineFight(bot, choice.slice(6))));
    let reaction = own && sure >= 0.6 ? opts[choice]?.reaction ?? null : null;
    // (hit after hit and nothing it is sure of: standing still until the client's next call is the one choice that is
    // certainly wrong. From a mob at arm's length, hit back, since walking does not shake off what walks as fast; from
    // anything else, leave the spot. One hit from something that shoots is enough: the next is already on its way)
    const melee = !!by && by !== 'creeper' && (bot.health > 6 || inescapable({ name: by })) && Object.values(bot.entities).some(x => x.name === by && x.position.distanceTo(me) <= 4);
    const off = e.kind === 'hurt' && (this.hits.length >= 2 || SHOOTER.test(by)) ? (melee ? opts[`fight_${by}`]?.reaction : null) ?? opts.leave.reaction ?? null : null;
    if (idle) { const now = (e.kind === 'hurt' || /^(flee|fight)_/.test(choice) ? reaction : null) ?? off; return { stop: !!now, reaction: now }; }
    if (stop < 0.6) return { stop: false, reaction: null };
    if (!reaction && /^(hurt|hostile_near)$/.test(e.kind) && routineFight(bot, by || String(e.data?.name ?? '')))
      reaction = { tool: 'attack', input: { target: 'hostile', within: 8, count: 20 }, why: `fight ${by || e.data?.name}` };
    reaction ??= off;
    // (a mob on its way and nothing sure to do about it: stopping would only leave the player standing there for it. The
    // errand goes on, and guard() answers the mob when it is near)
    return { stop: e.kind !== 'hostile_near' || !!reaction, reaction, hand: choice === 'replan' || by === 'player' };
  }

  // Cover going up round the player itself (not a house), or one block put where the hand reaches: done in a moment, and
  // worth more than the blow it would be put off for.
  private sheltering() {
    const c = this.runner.current, a = c?.args ?? {};
    const about = (p: any, me = this.bot().entity?.position) => !!me && Math.hypot(p.x + 0.5 - me.x, p.y - me.y, p.z + 0.5 - me.z) < 4;
    if (c?.name === 'place') return Date.now() - c.started < 2000 && a.y != null && about(a);
    return c?.name === 'build' && (a.positions?.length ? !!a.stay && a.positions.every((p: any) => about(p)) : a.shape === 'roof' || (a.shape === 'shelter' && !a.from));
  }

  // Looked at ten times a second: a mob with a sword in reach of the player is answered at once, whatever else is
  // going on. Two of them take 20 health in two seconds.
  guard() {
    if (this.pendingReaction) return;
    const r = this.need();
    if (!r || (r.tool === 'eat' && Date.now() - this.ate < 3200)) return;   // (a meal that failed is not tried again at once)
    if (r.tool === 'eat') this.ate = Date.now();
    if (r.tool === 'breathe') this.breathed = Date.now();
    if (r.tool === 'block') this.shielded = Date.now();
    if (this.runner.busy) this.interrupt({ kind: 'hostile_near', text: r.event }, r); else this.react(r);
  }

  // What the player's own state calls for at this moment, plain to see and with no question in it; null when nothing
  // presses. While work goes on that is only what is upon the player (a mob at arm's length, a shot in the air); with
  // nothing going on it is also what goes on hurting, and the wound that will not close without food.
  need(): (Reaction & { event: string }) | null {
    const bot = this.bot();
    if (!this.on || !bot.entity || bot.health <= 0 || (bot as any).isSleeping) return null;
    const doing = this.runner.current?.name ?? '', idle = !this.runner.busy;
    if (bot.oxygenLevel <= 5 && headUnderWater(bot) && !/swimming up for air$/.test(this.runner.current?.status ?? '') && Date.now() - this.breathed > 2000)
      return { event: `air ${bot.oxygenLevel}/20`, tool: 'breathe', input: {}, why: 'up for air' };
    if (/^(attack|out_of_lava)$/.test(doing) || (doing === 'enter_portal' && !/^walking to/.test(this.runner.current?.status ?? '')) || this.sheltering()) return null;
    if (idle && (bot.entity as any).isInLava) return { event: 'in lava', tool: 'out_of_lava', input: {}, why: 'get out of the lava' };
    // a shot on its way: shield up, facing it. (a blaze hits from 30 m and more, each hit burns for as much again)
    const shot = doing !== 'block' && [...bot.inventory.items(), bot.inventory.slots[45]].some(i => i?.name === 'shield') ? shotsAt(bot)[0] : undefined;
    // (nor is the bow let sink for one arrow in good health: a duel is won by shooting)
    // (nor does one on the way into cover stand still for a shot while there are more who shoot)
    // (one shield for an archer is enough: in good health a walk that goes on is out of its sight sooner than one that
    // stops for every arrow)
    if (shot && !(doing === 'go_to' && bot.health > 12 && /arrow/.test(shot.name ?? '') && Date.now() - this.shielded < 8000) && !closingIn(bot, 3).length && !(doing === 'move_away' && (shooters(bot).length > 1 || shutInWith(bot))) && !(doing === 'shoot' && bot.health > 12 && /arrow/.test(shot.name ?? ''))) {
      // (in a hole or a tunnel that has already let one through: the hole is closed. And a shield that has just been up
      // and has not ended it, with the player hit since or low on health, does not end it now either: into cover)
      const archer = doing !== 'shoot' && doing !== 'move_away' ? shooters(bot)[0]?.name : undefined;
      if (archer && this.hits.length && shutInWith(bot)) return { event: `${shot.name} on its way`, tool: 'move_away', input: { from: archer, distance: 16 }, why: 'close the hole they shoot through' };
      if (archer && Date.now() - this.shielded < 8000 && (bot.health <= 12 || this.hits.some(h => h.at > this.shielded)))
        return { event: `${shot.name} on its way`, tool: 'move_away', input: { from: archer, distance: 16 }, why: `into cover from the ${archer}` };
      return { event: `${shot.name} on its way`, tool: 'block', input: {}, why: `shield up against the ${shot.name}` };
    }
    if (doing === 'move_away') return null;
    const near = closingIn(bot, doing === 'block' ? 3 : 5);
    if (near.length) {
      // (bare hands do for one: it takes longer, but the footwork is the same)
      if (doing === 'go_to' && near.length > 1 && !bot.inventory.items().some(i => /_(sword|axe)$/.test(i.name))) return null;   // (a walk already leads away)
      const able = near.length === 1 || bot.inventory.items().some(i => /_(sword|axe)$/.test(i.name));
      const event = `${near[0].name} within ${near[0].position.distanceTo(bot.entity.position).toFixed(1)}m`;
      // (to go after one that shoots, out in the sight of several more, costs more than it brings: into cover. One on
      // foot at arm's length is struck.)
      if (near.every(e => SHOOTER.test(e.name ?? '')) && !enclosureHint(bot) && (shooters(bot).length >= 3 || (doing !== 'shoot' && shutInWith(bot))) && !(near[0].name !== 'blaze' && near[0].position.distanceTo(bot.entity.position) < 3.5)) return { event: `${event}, ${shooters(bot).length} in sight that shoot`, tool: 'move_away', input: { from: near[0].name, distance: 16 }, why: `into cover from the ${near[0].name}` };
      return able && (bot.health > breakOff(bot, near) || canGetUp(bot, near)) ? { event, tool: 'attack', input: { target: 'hostile', within: 8, count: 20 }, why: `defend against ${near.map(e => e.name).join(', ')}` }
        : { event, tool: 'move_away', input: { from: near[0].name, distance: 16 }, why: `get away from the ${near[0].name}` };
    }
    // a cloud that harms (dragon's breath, a thrown potion) lies where it lies: out of it, whatever one was about
    const me = bot.entity.position, now = Date.now();
    if ((clouds(bot)[0]?.edge ?? 9) < (idle ? 0.8 : 0) && (doing !== 'go_to' || this.hits.some(h => now - h.at < 1500)))
      return { event: 'in a harmful cloud', tool: 'move_away', input: { from: 'area_effect_cloud', distance: 10 }, why: 'out of the harmful cloud' };
    if (!idle || near.length) return null;
    // Below food 18 no wound closes, and fire takes a health a second: eating outpaces it.
    const burning = !!(Number((bot.entity as any).metadata?.[0]) & 1), food = bot.health <= 18 && bot.food < 20 ? bestFood(bot)?.name : undefined;
    if (food && (bot.food < 18 || bot.health <= (burning ? 14 : 10)) && !closingIn(bot, 8).length)
      return { event: 'hurt', tool: 'eat', input: { item: food }, why: `eat (hp ${Math.round(bot.health)}, food ${bot.food})` };
    return null;
  }
  private ate = 0;
  private breathed = 0;
  private shielded = 0;

  private interrupt(e: { kind: string; text: string }, reaction: Reaction | null) {
    if (reaction) this.pendingReaction = reaction;
    this.cutBy ||= e.kind;
    if (/^(chat|low_health)$/.test(e.kind) || e.kind === FOR_CLIENT) this.forClient = true;
    this.runner.interrupt(`event: ${e.text}${reaction ? ` (reflex: ${reaction.why})` : ''}`);
  }
}
