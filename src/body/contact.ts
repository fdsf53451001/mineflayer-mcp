import type { Bot } from 'mineflayer';
import type { Vec3 } from 'vec3';

export const CONTACT = new Set(['cactus', 'magma_block', 'campfire', 'soul_campfire', 'sweet_berry_bush', 'fire', 'soul_fire']);

function contactBlock(bot: Bot) {
  const pos = bot.entity?.position;
  if (!pos) return;
  for (const x of [0, -0.301, 0.301]) for (const z of [0, -0.301, 0.301]) {
    for (const y of [0, -0.08]) {
      const block = bot.blockAt(pos.offset(x, y, z).floored());
      if (block && CONTACT.has(block.name) && block.getProperties().lit !== false) return block;
    }
  }
}

// A short step off a damaging surface before anybody has been told of the hit.
export function watchContact(bot: Bot) {
  let target: Vec3 | undefined;
  let ticks = 0;
  const release = () => {
    if (target) bot.setControlState('forward', false);
    target = undefined;
  };
  bot.on('death', release);
  bot.on('respawn', release);
  bot.on('physicsTick', () => {
    if (!target) return;
    if (--ticks <= 0 || bot.health <= 0 || bot.entity.position.xzDistanceTo(target) < 0.3) return release();
    void bot.lookAt(target.offset(0, 1.62, 0), true).catch(release);
    bot.setControlState('forward', true);
  });
  return () => {
    const hazard = contactBlock(bot);
    if (!hazard || target || bot.health <= 0) return hazard?.name;
    const start = bot.entity.position.offset(0, 0.1, 0).floored();
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const side = start.offset(dx, 0, dz);
      if (side.equals(hazard.position)) continue;
      if (![0, 1].every(y => bot.blockAt(side.offset(0, y, 0))?.name === 'air')) continue;
      for (let drop = 0; drop <= 3; drop++) {
        const floor = bot.blockAt(side.offset(0, -1 - drop, 0));
        if (floor?.name === 'air') continue;
        if (floor?.boundingBox === 'block' && !CONTACT.has(floor.name) && floor.name !== 'powder_snow') {
          target = side.offset(0.5, 0, 0.5);
          ticks = 12;
          return hazard.name;
        }
        break;
      }
    }
    return hazard.name;
  };
}
