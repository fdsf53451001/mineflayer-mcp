import type { Bot } from 'mineflayer';

// Require an explicit choice for potentially harmful food and random teleportation.
const EXPLICIT_ONLY = new Set([
  'rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish',
  'chicken', 'suspicious_stew', 'chorus_fruit',
]);

export function foodInfo(bot: Bot, name: string) {
  // Some registry versions list fish buckets alongside their edible contents.
  if (name.endsWith('_bucket')) return undefined;
  return bot.registry.foodsByName?.[name];
}

export function bestFood(bot: Bot) {
  const options = (bot.currentWindow ?? bot.inventory).items().flatMap(item => {
    const food = foodInfo(bot, item.name);
    if (!food || EXPLICIT_ONLY.has(item.name)) return [];
    const recovery = bot.health < 20 && bot.food < 18 && bot.food + food.foodPoints >= 18;
    return [{ item, recovery, saturation: food.saturation ?? 0 }];
  });
  options.sort((a, b) => Number(b.recovery) - Number(a.recovery) || b.saturation - a.saturation);
  return options[0]?.item;
}

export function recoveryNote(bot: Bot): string | undefined {
  if (bot.health >= 20 || bot.food >= 18) return;
  const item = bestFood(bot);
  const points = item && foodInfo(bot, item.name)?.foodPoints;
  const option = item && points ? `Eating ${item.name} can restore ${Math.min(20 - bot.food, points)}.`
    : 'No ready food for automatic eating.';
  // Use the current registry so the estimate follows the server version.
  let cooking = '';
  if (!points || bot.food + points < 18) {
    for (const raw of (bot.currentWindow ?? bot.inventory).items()) {
      const uncooked = foodInfo(bot, raw.name);
      if (!uncooked) continue;
      const cooked = foodInfo(bot, raw.name === 'potato' ? 'baked_potato' : 'cooked_' + raw.name);
      if (!cooked || cooked.foodPoints <= (points ?? 0)) continue;
      const after = Math.min(20, bot.food + cooked.foodPoints);
      cooking = ` With a furnace and fuel, smelting one ${raw.name} before eating brings food to ${after}/20 instead of ${Math.min(20, bot.food + uncooked.foodPoints)}/20.`;
      if (after >= 18) break;
    }
  }
  return `recovery: need ${18 - bot.food} more food points for normal regeneration. Waiting alone will not heal you. ${option}${cooking}`;
}
