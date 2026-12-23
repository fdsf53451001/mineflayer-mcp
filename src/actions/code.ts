import { Vec3 } from 'vec3';
import { ActionError, type ActionContext } from './runtime.ts';
import { goals, goTo, explore, follow, moveAway, gotoGoal } from './movement.ts';
import { collect, pickup, dig } from './gather.ts';
import { craft, smelt } from './craft.ts';
import { place, build, placeAt } from './build.ts';
import { eat, equip, attack, give, drop, chest } from './life.ts';
import { sleep } from '../util/log.ts';

// Escape hatch: async JS written by the client, with the bot and the actions library. NOT a sandbox: it runs in this
// process with full access to the machine. Offered only with MC_ALLOW_CODE=1.
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

export async function runJs(ctx: ActionContext, args: { code: string }): Promise<string> {
  const actions = { goTo, explore, follow, moveAway, collect, pickup, dig, craft, smelt, place, build, placeAt, eat, equip, attack, give, drop, chest, gotoGoal };
  let fn: any;
  try { fn = new AsyncFunction('bot', 'ctx', 'actions', 'Vec3', 'goals', 'sleep', args.code); }
  catch (err: any) { throw new ActionError(`syntax error: ${err.message}`); }
  const out = await fn(ctx.bot, ctx, actions, Vec3, goals, (ms: number) => sleep(ms, ctx.signal));
  return `code returned: ${String(out ?? '(nothing)').slice(0, 1500)}`;
}
