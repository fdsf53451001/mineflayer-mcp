import { Vec3 } from 'vec3';
import { isBuilt } from '../body/body.ts';
import type { Bot } from 'mineflayer';
import { ActionError, type ActionContext } from './runtime.ts';
import { goals, gotoGoal, walkOnly } from './movement.ts';
import { placeNearby } from './build.ts';
import { visibleFace, countItem, fmtPos, inventoryCounts, resolveItemName, emptyHand } from '../perception/world.ts';
import { sleep, waitFor } from '../util/log.ts';
import { once } from 'node:events';
import prismarineItem from 'prismarine-item';

const COMMON = ['oak_', 'cobblestone', 'iron_', 'stick', 'coal', 'string', 'spruce_', 'birch_'];

interface Step { item: string; times: number; makes: number; table: boolean; recipe: any }
interface PlanResult { steps: Step[]; missing: Map<string, number> }

function ingredients(recipe: any): { id: number; count: number }[] {
  return (recipe.delta as any[]).filter(d => d.count < 0).map(d => ({ id: d.id, count: -d.count }));
}
function resultCount(recipe: any): number {
  return recipe.result?.count ?? (recipe.delta as any[]).find(d => d.count > 0)?.count ?? 1;
}

// Recursive crafting plan over a simulated inventory: which recipes to run in which order, and what raw
// materials are missing. Picks, per item, the recipe variant that best uses what we have.
export function planCraft(bot: Bot, item: string, count: number): PlanResult {
  const first = planTargets(bot, [[item, count]]);
  // if a step needs a crafting table and none is nearby or carried, the table itself is part of the plan
  const needsTable = first.steps.some(s => s.table) && !countItem(bot, 'crafting_table') &&
    !bot.findBlock({ matching: bot.registry.blocksByName.crafting_table.id, maxDistance: 24 });
  return needsTable && item !== 'crafting_table' ? planTargets(bot, [['crafting_table', 1], [item, count]]) : first;
}

function planTargets(bot: Bot, targets: [string, number][]): PlanResult {
  const reg = bot.registry;
  const inv = new Map<string, number>(inventoryCounts(bot));
  const steps: Step[] = [];
  const missing = new Map<string, number>();

  const solve = (name: string, need: number, depth: number, stack: Set<string>, inv: Map<string, number>, steps: Step[], missing: Map<string, number>): boolean => {
    const have = inv.get(name) ?? 0;
    if (have >= need) { inv.set(name, have - need); return true; }
    need -= have; inv.set(name, 0);
    const id = reg.itemsByName[name]?.id;
    // Something that is itself made from this is no source of it, unless it is at hand: ingots out of a block of ingots,
    // a bed out of a bed of another colour.
    const madeFrom = (n: string) => (inv.get(n) ?? 0) === 0 && (bot.recipesAll(reg.itemsByName[n].id, null, true) as any[]).some(r => ingredients(r).some(i => i.id === id));
    const recipes = id == null || depth > 7 || stack.has(name) ? [] : (bot.recipesAll(id, null, true) as any[]).filter(r => !ingredients(r).some(i => madeFrom(reg.items[i.id].name)));
    if (!recipes.length) { missing.set(name, (missing.get(name) ?? 0) + need); return false; }
    // score variants: prefer ingredients we hold, then ones made of the same material we hold
    // (oak_log -> oak_planks), then common materials; try all variants until one works
    const held = [...inv].filter(([, v]) => v > 0).map(([k]) => k);
    const score = (n: string, cnt: number) => {
      const have = inv.get(n) ?? 0;
      if (have >= cnt) return 3;
      const mat = n.split('_')[0];
      if (held.some(h => h.startsWith(mat + '_') || h === mat)) return 2 + have / cnt;
      return COMMON.some(c => n.startsWith(c)) ? 1 : 0;
    };
    const scored = recipes.map(r => ({ r, s: ingredients(r).reduce((s, i) => s + score(reg.items[i.id].name, i.count), 0) / Math.max(1, ingredients(r).length) }))
      .sort((a, b) => b.s - a.s);
    let best: { inv: Map<string, number>; steps: Step[]; missing: Map<string, number>; total: number } | null = null;
    for (const { r } of scored.slice(0, 24)) {
      const makes = resultCount(r), times = Math.ceil(need / makes);
      const inv2 = new Map(inv), steps2: Step[] = [], miss2 = new Map<string, number>();
      const st = new Set(stack); st.add(name);
      let ok = true;
      for (const ing of ingredients(r)) ok = solve(reg.items[ing.id].name, ing.count * times, depth + 1, st, inv2, steps2, miss2) && ok;
      steps2.push({ item: name, times, makes, table: !!r.requiresTable, recipe: r });
      inv2.set(name, (inv2.get(name) ?? 0) + times * makes - need);
      const total = [...miss2.values()].reduce((a, b) => a + b, 0);
      if (ok) { best = { inv: inv2, steps: steps2, missing: miss2, total: 0 }; break; }
      if (!best || total < best.total) best = { inv: inv2, steps: steps2, missing: miss2, total };
    }
    // Nothing of it is at hand and it takes no fewer pieces than there are to make: the thing itself is what to look
    // for (wool from a sheep, not four strings for each).
    if (depth && best!.total >= need && ![...best!.inv].some(([k, v]) => v < (inv.get(k) ?? 0))) {
      missing.set(name, (missing.get(name) ?? 0) + need);
      return false;
    }
    for (const [k, v] of best!.inv) inv.set(k, v);
    steps.push(...best!.steps);
    for (const [k, v] of best!.missing) missing.set(k, (missing.get(k) ?? 0) + v);
    return best!.total === 0;
  };
  const start = new Map(inv);
  for (const [item, count] of targets) solve(item, count + (start.get(item) ?? 0), 0, new Set(), inv, steps, missing);
  return { steps, missing };
}

// Go to a station block so it is within reach and in sight; false if it cannot be reached.
async function reachStation(ctx: ActionContext, block: any, stuckMs = 8000, ways = [true, false]): Promise<boolean> {
  const { bot } = ctx;
  const ok = () => bot.blockAt(block.position)?.name === block.name && bot.entity.position.offset(0, 1.62, 0).distanceTo(block.position.offset(0.5, 0.5, 0.5)) <= 4.2 && (bot.canSeeBlock(block) || visibleFace(bot, block.position));
  if (ok()) return true;
  const { x, y, z } = block.position;
  // on foot first: the way to a table is not worth a hole in a field or a wall
  for (const foot of ways) {
    const usual = foot ? walkOnly(bot) : () => {};
    try { await gotoGoal(ctx, foot ? new goals.GoalLookAtBlock(block.position, bot.world, { reach: 4 }) : new goals.GoalNear(x, y, z, 2), { label: `to the ${block.name}`, stuckMs, thinkMs: foot ? 1000 : undefined }); }
    catch (err) { if (ctx.signal.aborted) throw err; }
    finally { usual(); }
    ctx.check();
    if (bot.blockAt(block.position)?.name !== block.name) return false;
    await bot.lookAt(block.position.offset(0.5, 0.5, 0.5), true);
    if (ok() || await waitFor(ok, 500)) return true;
  }
  return false;
}

// Open a station's window safely: empty hand (a right-click on a block that is not really there would
// place the held block), and if the window does not open, check whether the station still exists.
export async function openStation<T>(ctx: ActionContext, name: 'crafting_table' | 'furnace', block: any, open: (b: any) => Promise<T>): Promise<{ value: T; block: any }> {
  const { bot } = ctx;
  for (let attempt = 0; ; attempt++) {
    ctx.check();
    if (bot.heldItem) { await emptyHand(bot); await bot.waitForTicks(2); }
    ctx.check();
    if (bot.blockAt(block.position)?.name !== name) {
      ctx.progress(`the ${name} at ${fmtPos(block.position)} disappeared before opening`);
      block = await ensureStation(ctx, name);
      ctx.check();
    }
    try { return { value: await open(block), block }; }
    catch (err: any) {
      ctx.check();
      if (!/windowOpen/.test(String(err?.message)) || attempt >= 2) throw err;
      try { bot.closeWindow(bot.currentWindow as any); } catch { /* none open */ }
      await sleep(500);
      if (bot.blockAt(block.position)?.name !== name) {
        ctx.progress(`the ${name} at ${fmtPos(block.position)} is not there any more; using another`);
        block = await ensureStation(ctx, name);
      } else {
        ctx.progress(`${name} did not open, retrying`);
        await gotoGoal(ctx, new goals.GoalLookAtBlock(block.position, bot.world, { reach: 3 }), { label: `to the ${name}`, stuckMs: 6000 }).catch(() => {});
      }
    }
  }
}

// Find a reachable station (crafting_table / furnace) nearby, or craft and place a new one.
async function ensureStation(ctx: ActionContext, name: 'crafting_table' | 'furnace', want?: [string, number]): Promise<any> {
  const { bot } = ctx;
  const id = bot.registry.blocksByName[name].id;
  // only a station at hand: a table or furnace costs a few blocks, and the walk to a far one leaves the safe spot
  const near = bot.findBlocks({ matching: id, maxDistance: 8, count: 4 })
    .sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position));
  // With a station in hand, avoid crossing terrain just to use a distant one.
  // If there is no room for it, keep the original route as a fallback.
  const carried = countItem(bot, name) > 0;
  let triedPlacement = false;
  for (const p of near) {
    ctx.check();
    if (carried && !triedPlacement && p.distanceTo(bot.entity.position) > 6) {
      triedPlacement = true;
      try { return await placeStation(ctx, name); }
      catch (err) {
        ctx.check();
        if (!(err instanceof ActionError) || !countItem(bot, name)) throw err;
      }
    }
    const b = bot.blockAt(p);
    if (b && await reachStation(ctx, b, 8000, [true])) return b;
  }
  const digThere = async () => { for (const p of near) { const b = bot.blockAt(p); if (b?.name === name && await reachStation(ctx, b, 8000, [false])) return b; } };
  // (a new one would use up what the work itself needs: rather dig the way to the old one)
  if (want && near.length && !countItem(bot, name) && planTargets(bot, [[name, 1], want]).missing.size) { const b = await digThere(); if (b) return b; }
  try {
    if (!countItem(bot, name)) {
      ctx.progress(`crafting a ${name}`);
      await craftItem(ctx, name, 1);
    }
    return await placeStation(ctx, name);
  } catch (err) {
    ctx.check();
    // (nothing to make one of, or no room for it: then dig the way to the old one)
    const b = await digThere();
    if (b) return b;
    throw err;
  }
}

async function placeStation(ctx: ActionContext, name: 'crafting_table' | 'furnace') {
  const { bot } = ctx;
  ctx.check();
  ctx.progress(`placing ${name}`);
  const p = await placeNearby(ctx, name);
  const b = bot.blockAt(p);
  if (b?.name !== name) throw new ActionError(`placing the ${name} failed`);
  if (!(await reachStation(ctx, b))) throw new ActionError(`cannot reach the ${name} just placed`);
  return b;
}

export async function ensureTable(ctx: ActionContext, want?: [string, number]): Promise<any> {
  return ensureStation(ctx, 'crafting_table', want);
}

function storageHint(ctx: ActionContext, missing: Map<string, number>): string {
  const { bot } = ctx;
  const dim = String(bot.game.dimension).replace('minecraft:', '');
  const hints: string[] = [];
  for (const s of ctx.memory.data.storage) {
    if (s.server !== ctx.body.server || s.dim !== dim) continue;
    const items = [...missing.keys()].filter(k => s.items[k] > 0);
    if (!items.length) continue;
    const pos = new Vec3(s.x, s.y, s.z);
    if ((bot as any).protectBuilds && !isBuilt(bot, pos)) continue;
    const block = bot.blockAt(pos);
    if (block && !['chest', 'barrel', 'trapped_chest'].includes(block.name)) continue;
    const age = Math.max(0, Math.floor((Date.now() - s.seen) / 60000));
    hints.push(`${fmtPos(pos)} (${age}m ago): ${items.map(k => `${s.items[k]} ${k}`).join(', ')}`);
    if (hints.length === 3) break;
  }
  return hints.length ? `; last seen in storage (verify before relying on it): ${hints.join('; ')}` : '';
}

// Switching back from a workbench changes the active window and its revision.
// Fetch the server's inventory before issuing another series of grid clicks.
async function syncInventory(ctx: ActionContext) {
  const bot = ctx.bot as Bot & { _syncWindow?: (window: Bot['inventory']) => Promise<void> };
  if (bot.currentWindow || !bot._syncWindow) return;
  ctx.check();
  await bot._syncWindow(bot.inventory);
  ctx.check();
  // An interrupted click can leave part of the next recipe in the grid.
  // Closing the player inventory lets the server return those ingredients.
  const pending = () => bot.inventory.selectedItem || bot.inventory.slots.slice(1, 5).some(Boolean);
  if (pending() && bot.supportFeature('stateIdUsed')) {
    if (!bot.inventory.emptySlotCount()) throw new ActionError('free inventory space before returning crafting materials');
    await bot.closeWindow(bot.inventory);
    ctx.check();
    await bot._syncWindow(bot.inventory);
    ctx.check();
    if (pending()) throw new ActionError('crafting grid still occupied after closing inventory');
  }
}

// One kind of ingredient, wanted many times: whole stacks are dragged over the grid (a drag spreads a stack evenly
// over its cells) and one shift-click takes every result: a few dozen clicks for a full stack of results where item
// by item takes that many for each one. Every click is sent with a stale state id, to which the server answers with
// the whole window: nothing is predicted on this side.
// Returns how many crafts it made (0: not applicable, the caller crafts one by one).
async function craftStacks(ctx: ActionContext, table: any, recipe: any, want: number): Promise<number> {
  const bot = ctx.bot as any;
  if (!bot._syncWindow || !bot.supportFeature('stateIdUsed')) return 0;
  const cells: number[] = [];
  const kinds = new Set<number>();
  if (recipe.inShape) (recipe.inShape as any[][]).forEach((row, y) => row.forEach((c, x) => { if (c.id !== -1) { cells.push(1 + x + 3 * y); kinds.add(c.id); } }));
  else (recipe.ingredients as any[] ?? []).forEach((c, i) => { cells.push(1 + i); kinds.add(c.id); });
  if (kinds.size !== 1 || !cells.length) return 0;
  const kind = [...kinds][0];
  const Item = (prismarineItem as any)(bot.registry);
  const made = await openStation(ctx, 'crafting_table', table, async t => {
    const win = await bot.openBlock(t);
    const click = async (slot: number, mode: number, mouseButton = 0) => {
      ctx.check();
      const synced = once(bot, `setWindowItems:${win.id}`, { signal: AbortSignal.timeout(4000) });
      bot._client.write('window_click', { windowId: win.id, stateId: -1, slot, mouseButton, mode, changedSlots: [], cursorItem: Item.toNotch(win.selectedItem) });
      await synced;
    };
    let each = 0;   // items in every cell of the grid = crafts ready
    try {
      for (;;) {
        // the largest stack that still fits under the wanted number of crafts
        let src = -1;
        for (let i = win.inventoryStart; i < win.inventoryEnd; i++) {
          const it = win.slots[i];
          if (it?.type !== kind) continue;
          const share = Math.floor(it.count / cells.length);
          if (share < 1 || each + share > Math.min(want, it.stackSize)) continue;
          if (src < 0 || it.count > win.slots[src].count) src = i;
        }
        if (src < 0) break;
        const share = Math.floor(win.slots[src].count / cells.length);
        await click(src, 0);                                   // the stack onto the cursor
        if (cells.length === 1) await click(cells[0], 0);
        else {
          await click(-999, 5, 0);                             // drag: start, each cell, end
          for (const cell of cells) await click(cell, 5, 1);
          await click(-999, 5, 2);
        }
        if (win.selectedItem) await click(src, 0);             // the remainder back where it came from
        each += share;
      }
      if (!each || !win.slots[0]) return 0;
      await click(0, 1);                                       // shift-click: every result into the inventory
      return each;
    } finally {
      // whatever is left in the grid or on the cursor goes back before the window closes
      try {
        if (win.selectedItem) { const free = win.firstEmptyInventorySlot?.(); if (free != null) await click(free, 0); }
        for (const cell of cells) if (win.slots[cell]) await click(cell, 1);
      } catch { /* the server returns them when the window closes */ }
      try { bot.closeWindow(win); } catch { /* already closed */ }
      await sleep(250);
    }
  }).then(r => r.value, err => { if (ctx.signal.aborted) throw err; ctx.progress(`stack crafting stopped (${String(err?.message ?? err).slice(0, 60)}), crafting one by one`); return 0; });
  await syncInventory(ctx).catch(() => {});
  return made;
}

async function craftItem(ctx: ActionContext, item: string, count: number, recheck = true): Promise<string[]> {
  const { bot } = ctx;
  const targetCount = countItem(bot, item) + count;
  const plan = planCraft(bot, item, count);
  if (plan.missing.size) {
    const miss = [...plan.missing].map(([k, v]) => `${v} ${k}`).join(', ');
    throw new ActionError(`cannot craft ${count} ${item}: missing ${miss}`, `gather the missing materials first (raw materials: collect blocks / smelt ores)${storageHint(ctx, plan.missing)}`, 'MISSING_RESOURCE');
  }
  const done: string[] = [];
  for (const s of plan.steps) {
    ctx.check();
    let table = s.table ? await ensureTable(ctx, [item, Math.max(1, targetCount - countItem(bot, item))]) : null;
    const id = bot.registry.itemsByName[s.item].id;
    let remaining = s.times;
    while (remaining > 0) {
      ctx.check();
      let recipes = bot.recipesFor(id, null, 1, table);
      // the inventory may lag behind the previous craft by a few ticks
      if (!recipes.length && await waitFor(() => bot.recipesFor(id, null, 1, table).length > 0, 1500)) recipes = bot.recipesFor(id, null, 1, table);
      if (!recipes.length && recheck) {   // (a bench set down on the way has taken planks that were meant for this)
        const outstanding = targetCount - countItem(bot, item);
        return outstanding <= 0 ? done : done.concat(await craftItem(ctx, item, outstanding, false));
      }
      if (!recipes.length) throw new ActionError(`recipe for ${s.item} not available with current inventory${s.table ? '' : ' (maybe needs a crafting table)'}`);
      const r = recipes.find((x: any) => x.delta.length === s.recipe.delta.length) ?? recipes[0];
      // craft as many as the inventory allows for this variant, at most `remaining`
      // In the player grid each result click changes the revision. Confirm
      // the returned stack before picking it up for the next iteration.
      if (table && remaining >= 8) {
        const before = countItem(bot, s.item);
        ctx.progress(`crafting ${s.item}: whole stacks`);
        await craftStacks(ctx, table, r, remaining);
        const got = Math.floor((countItem(bot, s.item) - before) / s.makes);
        if (got > 0) { remaining -= Math.min(got, remaining); if (remaining === 0) done.push(`${s.item} ×${s.times * s.makes}`); continue; }
      }
      // tools and armour one at a time: a batch refills the grid between results, and a refill that lags leaves a
      // different pattern in it (3 cobblestone short by one gave a stone hoe for the second pickaxe)
      // (likewise what takes much of the grid: a furnace short of five cobblestone is slabs)
      const single = bot.registry.itemsByName[s.item].stackSize === 1 || -(r.delta ?? []).filter((d: any) => d.count < 0).reduce((n: number, d: any) => n + d.count, 0) > 4;
      const n = !single && (table || !('_syncWindow' in bot)) ? Math.min(remaining, 64) : 1;
      ctx.progress(`crafting ${s.item} ×${n * s.makes}`);
      const before = countItem(bot, s.item);
      let made = n;
      // the server can roll back a craft that raced the previous one: verify, retry once
      for (let attempt = 0; ; attempt++) {
        ctx.check();
        try {
          if (table) table = (await openStation(ctx, 'crafting_table', table, async t => { await bot.craft(r, made, t); })).block;
          else await bot.craft(r, made, undefined);
          await syncInventory(ctx);
        }
        catch (err: any) {
          ctx.check();
          await syncInventory(ctx);
          // the craft may have gone through even though mineflayer reported an error: count before retrying
          if (await waitFor(() => countItem(bot, s.item) > before, 1500)) break;
          ctx.check();
          if (recheck && /missing ingredient/i.test(err.message)) {
            const outstanding = targetCount - countItem(bot, item);
            if (outstanding <= 0) return done;
            ctx.progress(`inventory changed while crafting ${s.item}, replanning ${outstanding} ${item}`);
            return done.concat(await craftItem(ctx, item, outstanding, false));
          }
          if (made > 1) { made = 1; continue; }   // variants may not have enough of one material for a batch
          throw new ActionError(`crafting ${s.item} failed: ${err.message}`);
        }
        if (await waitFor(() => countItem(bot, s.item) >= before + made * s.makes, 2500)) break;
        // a slow server may deliver a craft late: whatever arrived counts, never craft it twice
        if (await waitFor(() => countItem(bot, s.item) > before, 1500)) break;
        if (attempt >= 1) throw new ActionError(`crafting ${s.item} did not produce items (server rejected the craft)`, 'retry the craft');
        await sleep(400);
      }
      await sleep(150);
      // count what actually arrived: a batch can stop partway, the rest is crafted in the next round
      const got = Math.floor((countItem(bot, s.item) - before) / s.makes);
      if (got < 1) throw new ActionError(`crafting ${s.item} rolled back before confirmation`, 'check inventory and retry');
      remaining -= Math.min(got, remaining);
      if (remaining === 0) done.push(`${s.item} ×${s.times * s.makes}`);
    }
  }
  return done;
}

export async function craft(ctx: ActionContext, args: { item: string; count?: number; dry_run?: boolean }): Promise<string> {
  const { bot } = ctx;
  const item = resolveItemName(bot, args.item);
  if (!item) throw new ActionError(`unknown item "${args.item}"`, 'use the exact item id, e.g. wooden_pickaxe, oak_planks, stick, furnace');
  const count = Math.max(1, Math.min(args.count ?? 1, 256));
  if (args.dry_run) {
    const plan = planCraft(bot, item, count);
    const steps = plan.steps.map(s => `${s.item} ×${s.times * s.makes}${s.table ? ' (table)' : ''}`).join(' → ');
    return `plan for ${count} ${item}: ${steps || 'already have it'}${plan.missing.size ? `; MISSING: ${[...plan.missing].map(([k, v]) => `${v} ${k}`).join(', ')}${storageHint(ctx, plan.missing)}` : '; all materials available'}`;
  }
  await syncInventory(ctx);
  const before = countItem(bot, item);
  const done = await craftItem(ctx, item, count);
  // the inventory can lag behind the last craft by a few ticks
  await waitFor(() => countItem(bot, item) - before >= count, 2000);
  const after = countItem(bot, item);
  if (after - before < count) throw new ActionError(`crafted only ${after - before}/${count} ${item} (steps: ${done.join(', ')})`);
  return `crafted ${item} (now have ${after}); steps: ${done.join(', ')}`;
}

// smeltable inputs -> fuel value in items smelted per fuel item
const FUEL: [RegExp, number][] = [[/^coal_block$/, 80], [/^(coal|charcoal)$/, 8], [/_log$|_wood$|_stem$/, 1.5], [/_planks$/, 1.5], [/^(stick|leaf_litter)$/, 0.5]];

function pickFuel(bot: Bot, items: number, input: string, inv = inventoryCounts(bot)): { name: string; count: number; worth: number } | null {
  for (const [re, per] of FUEL) {
    for (const [name, have] of inv) {
      if (!re.test(name) || name === input) continue;
      const need = Math.ceil(items / per);
      if (have >= need) return { name, count: need, worth: need * per };
    }
  }
  return null;
}

function furnacesNear(ctx: ActionContext, maxDistance = 6): any[] {
  const { bot } = ctx;
  return bot.findBlocks({ matching: bot.registry.blocksByName.furnace.id, maxDistance, count: 8 })
    .sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position))
    .map(p => bot.blockAt(p)).filter(Boolean);
}

async function isFree(ctx: ActionContext, b: any): Promise<boolean> {
  const { value: f } = await openStation(ctx, 'furnace', b, x => ctx.bot.openFurnace(x));
  const free = !f.inputItem() && !f.outputItem();
  f.close();
  await sleep(250, ctx.signal);
  return free;
}

export async function smelt(ctx: ActionContext, args: { item?: string; count?: number; leave?: boolean; take?: boolean; one?: boolean }): Promise<string> {
  const { bot } = ctx;
  if (args.take) {
    // Empty the result slots of the furnaces at hand (loaded earlier with leave=true).
    const near = furnacesNear(ctx).length ? furnacesNear(ctx) : furnacesNear(ctx, 24);
    if (!near.length) throw new ActionError('no furnace within 24 blocks', 'go to the furnaces you loaded');
    const parts: string[] = [];
    for (const b of near) {
      ctx.check();
      if (!(await reachStation(ctx, b, 2500))) { parts.push(`${fmtPos(b.position)}: out of reach`); continue; }
      const { value: f } = await openStation(ctx, 'furnace', b, x => bot.openFurnace(x));
      try {
        const out = f.outputItem();
        const left = f.inputItem();
        if (out) await f.takeOutput();
        parts.push(`${fmtPos(b.position)}: ${out ? `took ${out.count} ${out.name}` : 'nothing ready'}${left ? `, ${left.count} ${left.name} still inside${f.fuelItem() || (f.fuel ?? 0) > 0 || String(bot.blockAt(b.position)?.getProperties?.().lit) === 'true' ? `, done in about ${left.count * 10}s` : ' and no fuel'}` : ', empty'}`);
      } finally { f.close(); }
      await sleep(250, ctx.signal);
    }
    return `furnaces: ${parts.join('; ')}`;
  }
  if (!args.item) throw new ActionError('smelt needs item (or take=true to collect from a furnace)');
  const input = resolveItemName(bot, args.item);
  if (!input) throw new ActionError(`unknown item "${args.item}"`);
  const have = countItem(bot, input);
  if (!have) throw new ActionError(`no ${input} in inventory`, `smelt takes the input item (e.g. raw_iron, sand, oak_log, beef), not the result`);
  if (args.count !== undefined && (!Number.isInteger(args.count) || args.count < 1)) throw new ActionError('smelt count must be a positive integer');
  const asked = Math.min(args.count ?? have, have, 64);
  // Side by side they are done in a fraction of the time (8 to a furnace: what one coal burns for;
  // and only as far as the fuel goes round: a block of coal is one furnace's)
  const shares = (n: number, step: number) => { const parts: number[] = []; for (let left = asked; left > 0; n--) { const p = n > 1 ? Math.min(left, step * Math.ceil(left / n / step)) : left; parts.push(p); left -= p; } return parts; };
  const cost = (parts: number[]) => { const inv = new Map(inventoryCounts(bot)); let sum = 0; for (const p of parts) { const f = pickFuel(bot, p, input, inv); if (!f) return Infinity; inv.set(f.name, inv.get(f.name)! - f.count); sum += f.worth; } return sum; };
  // (in equal shares, or in eights where that saves fuel)
  const split = (n: number) => cost(shares(n, 1)) <= cost(shares(n, 8)) ? shares(n, 1) : shares(n, 8), burnt = (n: number) => cost(split(n));
  let loads = args.leave && !args.one ? Math.min(4, Math.ceil(asked / 8)) : 1;
  if (loads > 1) {
    let free = countItem(bot, 'furnace') + Math.floor(countItem(bot, 'cobblestone') / 8);
    for (const b of furnacesNear(ctx)) { if (free >= loads) break; if (await reachStation(ctx, b, 2500) && await isFree(ctx, b)) free++; }
    loads = Math.max(1, Math.min(loads, free));
    const one = burnt(1) * 1.25 + 8;
    while (loads > 1 && !(burnt(loads) < Infinity && burnt(loads) <= one)) loads--;
  }
  if (loads > 1) {
    const parts: string[] = [];
    let left = asked;
    const sub: ActionContext = Object.assign(Object.create(ctx), { progress: (t: string) => ctx.progress(`${asked - left}/${asked} done; ${t}`) });
    for (const part of split(loads)) {
      try { parts.push(await smelt(sub, { item: input, count: part, leave: true, one: true })); }
      catch (e) { if (ctx.signal.aborted || !parts.length || !(e instanceof ActionError)) throw e; parts.push(`${left} ${input} kept: ${e.message}`); break; }
      left -= part;
      sub.progress('furnace loaded');
    }
    return parts.join('; ').replaceAll(', collect with smelt take=true', '') + '; collect with smelt take=true';
  }
  // as many as the fuel at hand is enough for
  let count = asked;
  while (count > 1 && !pickFuel(bot, count, input)) count--;
  const short = count < asked ? `; the fuel is enough for ${count} of ${asked}` : '';
  if (!pickFuel(bot, count, input)) throw new ActionError(`no fuel for ${asked} items`, 'coal smelts 8 items, planks/logs 1.5, sticks 0.5; get coal (coal_ore) or use planks');
  // use a furnace that is empty: several can run side by side, and one left with unburnt input does not block the rest
  let station: any = null;
  {
    const near = furnacesNear(ctx);
    let far = 0;
    for (const b of near) {
      ctx.check();
      if (!(await reachStation(ctx, b, 2500))) { far++; continue; }
      if (await isFree(ctx, b)) { station = b; break; }
    }
    if (!station && near.length && !countItem(bot, 'furnace') && !planCraft(bot, 'furnace', 1).missing.size) await craftItem(ctx, 'furnace', 1);
    if (!station && near.length && !countItem(bot, 'furnace'))
      throw new ActionError(`no free furnace at hand: ${near.length - far} busy${far ? `, ${far} not to be got at from here` : ''}`, 'collect with smelt take=true, or craft another furnace (8 cobblestone) and smelt again: it is placed automatically');
    if (!station && near.length) station = await placeStation(ctx, 'furnace');
  }
  station ??= await ensureStation(ctx, 'furnace');
  // chosen after the furnace is there: making one (and its crafting table) may use up the planks counted before
  const fuel = pickFuel(bot, count, input);
  if (!fuel) throw new ActionError(`no fuel left for ${count} items after setting up the furnace`, 'coal smelts 8 items, planks/logs 1.5, sticks 0.5');
  const { value: furnace, block: fb } = await openStation(ctx, 'furnace', station, b => bot.openFurnace(b));
  const outBefore = inventoryCounts(bot);
  let taken = 0, outputName = '', started = false;
  const takeResult = async () => {
    const out = furnace.outputItem();
    if (!out) return;
    outputName = out.name;
    const n = out.count;
    await furnace.takeOutput();
    taken += n;
  };
  try {
    ctx.check();
    if (furnace.inputItem() || furnace.outputItem()) {
      throw new ActionError(`furnace at ${fmtPos(fb.position)} is occupied`, 'collect its result with smelt take=true, or use a different furnace');
    }
    // fuel of another kind left from the last use: the slot holds one kind, so take it back first
    if (furnace.fuelItem() && furnace.fuelItem()!.name !== fuel.name) await furnace.takeFuel();
    await furnace.putFuel(bot.registry.itemsByName[fuel.name].id, null, fuel.count);
    ctx.check();
    started = true;
    await furnace.putInput(bot.registry.itemsByName[input].id, null, count);
    if (args.leave) {
      started = false;
      return `loaded furnace ${fmtPos(fb.position)} with ${count} ${input} and ${fuel.count} ${fuel.name}; done in about ${count * 10}s, collect with smelt take=true${short}`;
    }
    const deadline = Date.now() + count * 10_500 + 15_000;
    let lastProgress = Date.now();
    while (Date.now() < deadline) {
      ctx.progress(`smelting ${input}: ${taken}/${count} done`);
      await sleep(1000, ctx.signal);
      if (furnace.outputItem()) { await takeResult(); lastProgress = Date.now(); }
      if (taken >= count) break;
      if (!furnace.inputItem() && !furnace.outputItem() && taken > 0) break;
      if (Date.now() - lastProgress > 25_000) throw new ActionError(`smelting stalled after ${taken}/${count} items`, 'the furnace may be out of fuel; add fuel (coal, planks) and smelt again');
    }
  } finally {
    // take back whatever is left so nothing is stranded
    if (started) {
      try { await takeResult(); } catch { /* check the inventory below */ }
      try { if (furnace.inputItem()) await furnace.takeInput(); } catch { /* window closed */ }
    }
    furnace.close();
  }
  const gained = () => (inventoryCounts(bot).get(outputName) ?? 0) - (outBefore.get(outputName) ?? 0);
  if (!outputName || taken < count || !(await waitFor(() => gained() >= count, 1500))) {
    throw new ActionError(`smelted only ${outputName ? Math.max(0, gained()) : 0}/${count} from ${input}`, 'check the fuel and remaining input before retrying');
  }
  return `smelted at furnace ${fmtPos(fb.position)} using ${fuel.count} ${fuel.name}: ${outputName} +${gained()}${short}`;
}
