import test from 'node:test';
import assert from 'node:assert/strict';
import type { Bot } from 'mineflayer';
import { bestFood, foodInfo, recoveryNote } from '../src/perception/food.ts';
import { eat } from '../src/actions/life.ts';
import type { ActionContext } from '../src/actions/runtime.ts';

function kitchen(names: string[]) {
  const items = names.map(name => ({ name, count: 1 }));
  const bot = {
    health: 6, food: 11, game: { gameMode: 'survival' },
    inventory: { items: () => items, slots: [] },
    registry: {
      foodsByName: {
        bread: { foodPoints: 5, saturation: 60 },
        golden_carrot: { foodPoints: 6, saturation: 170 },
        pumpkin_pie: { foodPoints: 8, saturation: 76 },
        chicken: { foodPoints: 2 }, salmon_bucket: { foodPoints: 2 },
        pufferfish: { foodPoints: 1 }, chorus_fruit: { foodPoints: 4 },
      },
      itemsByName: Object.fromEntries(items.map(it => [it.name, it])),
    },
    equip: async () => {}, consume: async () => {},
  };
  return { bot: bot as unknown as Bot, items };
}

test('while injured prefer food that enables regeneration, otherwise use saturation', () => {
  const { bot } = kitchen(['golden_carrot', 'pumpkin_pie']);
  assert.equal(bestFood(bot)?.name, 'pumpkin_pie');
  assert.match(recoveryNote(bot)!, /7 more.*pumpkin_pie.*8/);
  bot.food = 12;
  assert.equal(bestFood(bot)?.name, 'golden_carrot');
  bot.health = 20;
  assert.equal(recoveryNote(bot), undefined);
});

test('automatic eating avoids side effects and fish buckets, explicit food still works', async () => {
  const { bot, items } = kitchen(['chicken', 'salmon_bucket', 'pufferfish', 'chorus_fruit']);
  assert.equal(bestFood(bot), undefined);
  assert.equal(foodInfo(bot, 'salmon_bucket'), undefined);
  assert.match(recoveryNote(bot)!, /No ready food/);
  bot.consume = async () => { items.shift(); bot.food += 2; };
  const ctx = { bot, signal: new AbortController().signal, check() {} } as ActionContext;
  await assert.rejects(eat(ctx, {}), /side effects/);
  await assert.rejects(eat(ctx, { item: 'salmon_bucket' }), /not edible/);
  assert.match(await eat(ctx, { item: 'chicken' }), /ate chicken/);
});

test('an unrelated consume callback cannot claim the meal succeeded', async () => {
  const { bot } = kitchen(['bread']);
  const ctx = { bot, signal: new AbortController().signal, check() {} } as ActionContext;
  await assert.rejects(eat(ctx, {}), /could not confirm/);
});

test('an injured bot sees the food tradeoff before eating a raw ingredient', () => {
  const { bot } = kitchen(['rabbit']);
  Object.assign(bot.registry.foodsByName, { rabbit: { foodPoints: 3 }, cooked_rabbit: { foodPoints: 5 } });
  bot.food = 12;
  assert.match(recoveryNote(bot)!, /rabbit.*17\/20 instead of 15\/20/);
  bot.food = 15;
  assert.doesNotMatch(recoveryNote(bot)!, /smelting/);
});
