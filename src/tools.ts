import type { ActionContext } from './actions/runtime.ts';
import { enterPortal, goTo, explore, follow, moveAway } from './actions/movement.ts';
import { collect, pickup, dig } from './actions/gather.ts';
import { craft, smelt, planCraft } from './actions/craft.ts';
import { place, build, coverWalk, tidy } from './actions/build.ts';
import { eat, equip, attack, sleepInBed, give, drop, chest } from './actions/life.ts';
import { lure } from './actions/animals.ts';
import { runJs } from './actions/code.ts';
import { buildBlueprint } from './actions/blueprint.ts';
import { use, plant } from './actions/farm.ts';
import { useItem, shoot } from './actions/item.ts';
import { sail } from './actions/boat.ts';

const pos = { type: 'object', properties: { x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' } }, required: ['x', 'y', 'z'] };

// A tool as MCP describes it: a name, a text and the JSON schema of its arguments.
export interface ToolDef { name: string; description: string; input_schema: { type: 'object'; properties?: Record<string, any>; required?: string[] } }
// World actions: run under the ActionRunner (interruptible, verified outcome). Timeout in seconds.
export interface ActionTool { def: ToolDef; run: (ctx: ActionContext, input: any) => Promise<string>; timeout: number }

export const ACTION_TOOLS: Record<string, ActionTool> = {
  go_to: {
    timeout: 180, run: goTo, def: {
      name: 'go_to', description: 'Walk to a position (x,z with optional y), a player, a place (bed = where you last slept, storage = the chest you last used), or the nearest block of a type (e.g. crafting_table). surface=true leads up from underground to dry open ground in the overworld, and with x,z on from there to that place.',
      input_schema: { type: 'object', properties: { dry_run: { type: 'boolean', description: 'with coordinates: only tell what the route would be (steps, what it digs, deepest drop, lava beside it); does not move' }, surface: { type: 'boolean' }, x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' }, player: { type: 'string' }, place: { type: 'string' }, block: { type: 'string' }, range: { type: 'integer', minimum: 0, description: 'default 1 for coordinates and 2 for blocks or players. Use 0 to stand at exact coordinates or inside a passable block.' } } },
    },
  },
  enter_portal: {
    timeout: 120, run: enterPortal, def: {
      name: 'enter_portal', description: 'Walk into a nearby active portal and wait for a verified dimension change. Check the new surroundings before moving again.',
      input_schema: { type: 'object', properties: { block: { type: 'string', enum: ['nether_portal', 'end_portal'] } }, required: ['block'] },
    },
  },
  explore: {
    timeout: 150, run: explore, def: {
      name: 'explore', description: 'Travel horizontally (may descend underground; use go_to surface=true first for surface resources) 16-160 blocks in a compass direction (N, NE, E, ... or omit for an unexplored one) to find new resources/biomes. Reports what came into range.',
      input_schema: { type: 'object', properties: { direction: { type: 'string', enum: ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] }, distance: { type: 'integer' } } },
    },
  },
  sail: {
    timeout: 130, run: sail, def: {
      name: 'sail', description: 'Cross water in a boat (8 m/s; swimming does 2): puts the boat you carry on the nearest open water, rows toward x,z around land as far as the water goes, gets out at the end and takes the boat along. On a long crossing it stops after about 100 s still sitting in the boat: call it again.',
      input_schema: { type: 'object', properties: { x: { type: 'integer' }, z: { type: 'integer' } }, required: ['x', 'z'] },
    },
  },
  follow: {
    timeout: 610, run: follow, def: {
      name: 'follow', description: 'Follow a player for some seconds (default 120, max 600).',
      input_schema: { type: 'object', properties: { player: { type: 'string' }, distance: { type: 'integer' }, seconds: { type: 'integer' } }, required: ['player'] },
    },
  },
  lure: {
    timeout: 400, run: lure, def: {
      name: 'lure', description: 'Lead animals to a spot (into a pen, through its open gate) by holding the food they follow (sheep/cows: wheat, pigs: carrot, chickens: seeds): gathers up to count of them nearby, then walks at their pace. They stop about 2 blocks before you, so give a spot well inside (the middle of a pen at least 4x4 inside). For a flat pen, specify gate coordinates and count to exit, close and verify the herd, retrying up to twice. With no gate, close it yourself using use.',
      input_schema: { type: 'object', properties: { animal: { type: 'string' }, gate: { type: 'object', properties: { x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' } }, required: ['x', 'y', 'z'] }, x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' }, count: { type: 'integer' } }, required: ['animal', 'x', 'y', 'z'] },
    },
  },
  move_away: {
    timeout: 60, run: moveAway, def: {
      name: 'move_away', description: 'Move away from a mob/player type (or from all hostile mobs if "from" is omitted) by some distance (default 16).',
      input_schema: { type: 'object', properties: { from: { type: 'string' }, distance: { type: 'integer' } } },
    },
  },
  collect: {
    timeout: 300, run: (ctx, input) => {
      const item = input.until_craftable;
      if (!item) return collect(ctx, input);
      if (typeof item !== "string" || !Object.hasOwn(ctx.bot.registry.itemsByName, item)) throw new Error(`unknown recipe target: ${item}`);
      return collect(ctx, input, () => planCraft(ctx.bot, item, 1).missing.size ? undefined : item);
    }, def: {
      name: 'collect', description: 'Mine/chop blocks of a type until `count` of their drops are in the inventory (e.g. oak_log, stone -> cobblestone, iron_ore -> raw_iron, sand). "log" means any log. Picks the right tool, picks up drops, and explores outward if none are in range. Fails with a hint if a better tool is required.',
      input_schema: { type: 'object', properties: { block: { type: 'string' }, count: { type: 'integer' }, until_craftable: { type: 'string', description: 'Optional recipe id. Stop early when materials suffice for one, including a table if needed. Omit for exact delivery counts.' }, max_distance: { type: 'integer', description: 'how far from here it may roam (default 96)' } }, required: ['block'] },
    },
  },
  pickup: {
    timeout: 30, run: pickup, def: { name: 'pickup', description: 'Pick up dropped items within 16 blocks. It walks to those within 5 blocks of your own height; radius = how far from where you stand it may go, then to other levels too (a small one keeps you under cover).', input_schema: { type: 'object', properties: { radius: { type: 'integer', minimum: 1, maximum: 16 } } } },
  },
  dig: {
    timeout: 240, run: dig, def: {
      name: 'dig', description: 'Dig out one block or a box region (x,y,z to to_x,to_y,to_z; max 256 blocks): tunnels, stairs, clearing space, escaping.',
      input_schema: { type: 'object', properties: { x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' }, to_x: { type: 'integer' }, to_y: { type: 'integer' }, to_z: { type: 'integer' } }, required: ['x', 'y', 'z'] },
    },
  },
  craft: {
    timeout: 120, run: craft, def: {
      name: 'craft', description: 'Craft an item. Resolves the whole recipe tree from the inventory (logs -> planks -> sticks -> tool), crafts and places a crafting table when needed. If materials are missing it says exactly which raw materials. dry_run=true only shows the plan.',
      input_schema: { type: 'object', properties: { item: { type: 'string' }, count: { type: 'integer' }, dry_run: { type: 'boolean' } }, required: ['item'] },
    },
  },
  smelt: {
    timeout: 700, run: smelt, def: {
      name: 'smelt', description: 'Smelt/cook an input item (raw_iron, raw_gold, sand, beef, oak_log...) in a furnace; finds, crafts or places a furnace and picks fuel. ~10s per item. leave=true loads up to 4 furnaces side by side (8 cobblestone each if there are too few) and returns at once: do other work meanwhile; take=true collects what the furnaces nearby have finished.',
      input_schema: { type: 'object', properties: { item: { type: 'string' }, count: { type: 'integer' }, leave: { type: 'boolean' }, take: { type: 'boolean' } } },
    },
  },
  place: {
    timeout: 30, run: place, def: { name: 'place', description: 'Place one block at x,y,z (needs a solid neighbor); without y on the ground at x,z; without any coordinates on free ground near you (chest, furnace, table, bed, torch). item can be a block with state like "repeater[facing=west]" or "lever[face=wall,facing=north]" (same notation as build palettes), or an item that places a block (redstone, torch, wheat_seeds). For more than one block use build.', input_schema: { type: 'object', properties: { item: { type: 'string' }, x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' } }, required: ['item'] } },
  },
  build: {
    timeout: 900, run: async (ctx, a) => {
      const since = Date.now(), text = await (a.layers || a.palette || a.origin ? buildBlueprint(ctx, a) : build(ctx, a));
      return a.stay || a.shape === 'roof' || (a.shape === 'shelter' && !a.from) ? text : text + await tidy(ctx, since);
    }, def: {
      name: 'build', description: `Build a whole structure in ONE call (never place blocks one by one). Checks materials and whether it fits the terrain first (nothing is placed if it does not fit), and verifies the result. Before designing, look at the site (look mode=layers over the area, or find_flat): ground is rarely flat, and redstone dust and rails need a solid block under every cell.
Two forms:
1) Shape: item + shape over the box from..to: fill (solid), walls (4 walls), hollow_box (walls+floor+roof, requires at least 3×4×3 in x,y,z to stand inside), shelter (walls+roof around an existing floor; to hide inside at once: omit from and to, it is built around your feet), roof (only item: 3×3 right over your head, open at the sides; endermen, 3 high, cannot come under it and phantoms cannot swoop at you). Shelter leaves workstations and containers in place. Check for openings after building. door=true leaves a 1x2 doorway.
2) Blueprint (houses, farms, redstone): origin + palette + layers. layers[0] is at origin.y, each next layer 1 higher. In a layer, row r is z=origin.z+r (rows go SOUTH), character c is x=origin.x+c (columns go EAST). ' ' = leave as is, '.' = must be air (dug out). To change something you built, build the new design over it: blocks you placed yourself that differ are dug and replaced; other blocks there stay unless marked '.'. Palette maps one character to a block, optionally with state: "oak_planks", "glass_pane", "oak_door[facing=south]" (a door goes in the lower of its 2 cells; any facing works), "oak_stairs[facing=north,half=bottom]" (you climb them walking toward facing), "torch[facing=east]" / "lever[face=wall,facing=east]" (stuck on the block WEST of it, pointing east), "repeater[facing=west]" (the signal travels OPPOSITE to facing: this one sends it east; same for comparator), "redstone_wire", "redstone_lamp", "oak_log[axis=x]". Max 1500 cells; split big builds (e.g. floor+walls, then roof). Read the building or redstone skill first for designs.`,
      input_schema: {
        type: 'object', properties: {
          item: { type: 'string' }, shape: { type: 'string', enum: ['fill', 'walls', 'hollow_box', 'shelter', 'roof'] }, from: pos, to: pos, positions: { type: 'array', items: pos }, door: { type: 'boolean' },
          stay: { type: 'boolean', description: 'shape form only: do not walk; place only the cells within reach (4.5) of where you stand and report the rest' },
          origin: pos, palette: { type: 'object', additionalProperties: { type: 'string' } }, layers: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
          clear: { type: 'boolean', description: 'blueprint: also clear blocks in " " cells of the bounding box' },
        },
      },
    },
  },
  cover_walk: {
    timeout: 300, run: coverWalk, def: {
      name: 'cover_walk', description: 'Go straight along x or z at the level you stand on inside a closed tube that is built around you as you go (floor, walls, roof, a plug in front): crosses open ground, bridges or gaps under fire from blazes, ghasts or skeletons without being hit. About 4-7 blocks and 2 s per cell; you end closed in.',
      input_schema: { type: 'object', properties: { x: { type: 'integer', description: 'walk along x to this x' }, z: { type: 'integer', description: 'or along z to this z' } } },
    },
  },
  use: {
    timeout: 60, run: use, def: {
      name: 'use', description: 'Right-click a block at x,y,z, optionally holding an item: flip levers, press buttons, open/close doors and gates, till with a hoe, plant seeds on farmland, bone meal on crops. Fill a bucket by targeting a water or lava source directly. Pour a water_bucket or lava_bucket against a visible solid face (face=up places the source one block above). Reports observed changes.',
      input_schema: { type: 'object', properties: { x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' }, item: { type: 'string' }, face: { type: 'string', enum: ['up', 'down', 'north', 'south', 'east', 'west'] } }, required: ['x', 'y', 'z'] },
    },
  },
  plant: {
    timeout: 400, run: async (ctx, a) => { const since = Date.now(); return await plant(ctx, a) + await tidy(ctx, since); }, def: {
      name: 'plant', description: 'First find water (look mode=top shows ~): farmland must be within 4 blocks of water horizontally, on the same level, or it dries out. Then farm a rectangle of ground in ONE call (from..to by x,z, max 128 cells): tills dirt/grass with your hoe and plants the seed (wheat_seeds, carrot, potato, beetroot_seeds) on every cell. Cells with no water in range are left untouched and reported (dry_ok=true to plant them anyway). Harvest later with collect (it only takes ripe crops and replants).',
      input_schema: { type: 'object', properties: { from: { type: 'object', properties: { x: { type: 'integer' }, z: { type: 'integer' } }, required: ['x', 'z'] }, to: { type: 'object', properties: { x: { type: 'integer' }, z: { type: 'integer' } }, required: ['x', 'z'] }, seed: { type: 'string' }, y: { type: 'integer', description: 'ground level (default: the block you stand on)' }, dry_ok: { type: 'boolean', description: 'also plant cells without water nearby' }, bone_meal: { type: 'boolean', description: 'then use bone_meal on every crop of the area until it is ripe (about 3 per crop; craft bone_meal from bones first)' } }, required: ['from', 'to'] },
    },
  },
  equip: {
    timeout: 15, run: equip, def: { name: 'equip', description: 'Equip an item (to hand, or to its armor slot automatically). item="armor" equips the best armor you have; slot=hand also takes a worn piece off.', input_schema: { type: 'object', properties: { item: { type: 'string' }, slot: { type: 'string', enum: ['hand', 'off-hand', 'head', 'torso', 'legs', 'feet'] } }, required: ['item'] } },
  },
  eat: {
    timeout: 15, run: eat, def: { name: 'eat', description: 'Eat food. Automatic selection skips risky food such as raw chicken, pufferfish and chorus fruit. Specify an item to override. Usually requires food < 20.', input_schema: { type: 'object', properties: { item: { type: 'string' } } } },
  },
  attack: {
    timeout: 100, run: attack, def: {
      name: 'attack', description: 'Fight a mob type or player (target="hostile" = nearest hostile) until `count` are killed; equips the best weapon and picks up drops. Against several at once, or an enderman, it goes 3 blocks up on a pillar first, if there are blocks and room for it: what fights on foot does not reach the player there. For animals use a specific observed species such as cow or rabbit. "animal" is not a valid type.',
      input_schema: { type: 'object', properties: { target: { type: 'string' }, count: { type: 'integer' }, seconds: { type: 'integer', description: 'at most so long (max 90; default 90, walled in or with stay 60)' }, stay: { type: 'boolean', description: 'fight from this very spot (an enderman from a pillar on it), without going after them or their drops' } }, required: ['target'] },
    },
  },
  use_item: {
    timeout: 110, run: useItem, def: {
      name: 'use_item', description: 'Right-click with an item in the air (not on a block: that is use): throw an ender_eye, ender_pearl, snowball or splash potion, optionally toward a position. Reports what the thrown thing did. An ender_eye flies toward the nearest stronghold: the result gives its heading and points along that line; throw again every few hundred blocks, and where it sinks into the ground the stronghold is below. seconds holds the click down (a shield, a spyglass). on = a mob type: walk to the nearest one and right-click it with the item instead, count times (hand gold_ingot to a piglin to barter, about 6 s each; wheat to a cow).',
      input_schema: { type: 'object', properties: { item: { type: 'string' }, toward: pos, seconds: { type: 'integer' }, on: { type: 'string' }, count: { type: 'integer' } }, required: ['item'] },
    },
  },
  shoot: {
    timeout: 90, run: shoot, def: {
      name: 'shoot', description: 'Shoot the bow at the nearest entity of a type (blaze, ghast, end_crystal, ender_dragon, skeleton...), or at a point given as target \"x,y,z\", from where you stand, up to `shots` arrows (default 5), until none is left in sight. Needs a bow and arrows and a clear line to the target, within about 60 blocks. For things out of sword reach.',
      input_schema: { type: 'object', properties: { target: { type: 'string' }, shots: { type: 'integer' }, dry_run: { type: 'boolean', description: 'only tell whether a shot from here would reach it and what is in the way; shoots nothing' }, lob: { type: 'boolean', description: 'when the flat shot is blocked, shoot high over the obstacle: lands metres off' } }, required: ['target'] },
    },
  },
  sleep: {
    timeout: 120, run: sleepInBed, def: { name: 'sleep', description: 'Sleep in the nearest bed (night only); skips the night and sets the respawn point.', input_schema: { type: 'object', properties: {} } },
  },
  give: {
    timeout: 120, run: give, def: { name: 'give', description: 'Walk to a player and toss them items.', input_schema: { type: 'object', properties: { player: { type: 'string' }, item: { type: 'string' }, count: { type: 'integer' } }, required: ['player', 'item'] } },
  },
  drop: {
    timeout: 30, run: drop, def: { name: 'drop', description: 'Drop items on the ground (e.g. junk when the inventory is full): one item with an optional count, or items = a list of kinds to drop all of. toward = throw them toward that position and stay in place (to a mob such as a piglin, through a window, across a gap).', input_schema: { type: 'object', properties: { item: { type: 'string' }, count: { type: 'integer' }, items: { type: 'array', items: { type: 'string' } }, toward: pos } } },
  },
  chest: {
    timeout: 90, run: chest, def: {
      name: 'chest', description: 'Use a chest or barrel within 24 blocks at position, or the nearest if omitted (while builds are protected, deposit and withdraw use only chests you placed yourself): list contents, deposit items (all non-tools if items omitted), or withdraw items (all if items omitted).',
      input_schema: { type: 'object', properties: { position: pos, mode: { type: 'string', enum: ['list', 'deposit', 'withdraw'] }, items: { type: 'array', items: { type: 'object', properties: { item: { type: 'string' }, count: { type: 'integer' } }, required: ['item'] } } }, required: ['mode'] },
    },
  },
};

export const RUN_JS: ActionTool = {
  timeout: 120, run: runJs, def: {
    name: 'run_js', description: 'Escape hatch: run an async JavaScript function body with `bot` (mineflayer), `actions` (the tool functions: actions.collect(ctx,{...}) etc.), `ctx`, `Vec3`, `goals`, `sleep(ms)`. Return a string describing the result. Use only when no tool can do the job.',
    input_schema: { type: 'object', properties: { code: { type: 'string' }, timeout_s: { type: 'integer' } }, required: ['code'] },
  },
};

// Looking, speaking and waiting: no world action.
export const VIEW_TOOLS: ToolDef[] = [
  {
    name: 'say', description: 'Say something in the game chat. This is the ONLY way players hear you. Keep it short; use the language the player used.',
    input_schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  {
    name: 'find', description: 'Search loaded chunks (128 blocks around, max_distance up to 200) for a block type and list the nearest positions. For crops with growth stages, report ripe plants first. Use for ores or anything not in the observation. mob = an entity type instead (piglin, ghast, enderman): lists every one the server is sending, also beyond the 32 m of the observation. biome = the nearest places of a biome (plains, desert, warped_forest ...) in the loaded terrain. When nothing is found the answer says how far the terrain has been seen in each direction.',
    input_schema: { type: 'object', properties: { block: { type: 'string' }, mob: { type: 'string' }, biome: { type: 'string' }, max_distance: { type: 'integer' } } },
  },
  {
    name: 'inspect', description: 'Detailed look around: full inventory with slots, armor/durability, nearby entities with health, and blocks around you (3x3 columns). Use when the observation is not enough.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'look', description: 'See the world as text. mode "top": top-down map around you (or x,y,z) with surface blocks and heights, radius up to 16: use it to understand terrain, water, trees, and where things are. mode "layers": horizontal slices of the box from..to (max 24x16x24), bottom first, in the same row/column layout as build blueprints, with block states (redstone power, facing, crop age): use it to plan a build on a site and to check what you built. mode "side": a vertical slice through x,z (axis "x" west→east or "z" north→south, radius = half width up to 16) from high above down to 8 below: use it for anything tall or deep (towers, mob farms, shafts, cliffs); the top view lists tall builds near you.',
    input_schema: { type: 'object', properties: { mode: { type: 'string', enum: ['top', 'layers', 'side'] }, x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' }, radius: { type: 'integer' }, axis: { type: 'string', enum: ['x', 'z'] }, from: pos, to: pos }, required: ['mode'] },
  },
  {
    name: 'find_flat', description: 'Find building sites: the best width x length rectangles of level ground near you (or near x,z), with how much filling/digging and how many trees each needs.',
    input_schema: { type: 'object', properties: { width: { type: 'integer' }, length: { type: 'integer' }, x: { type: 'integer' }, z: { type: 'integer' }, radius: { type: 'integer' } }, required: ['width', 'length'] },
  },
  {
    name: 'wait', description: 'Wait for the specified duration (1–600 seconds) unless interrupted. A phase already in effect returns immediately. Use until=night when you need darkness. If avoiding darkness, use available daylight for safe work, then wait until=day from shelter. For natural healing use until=recovered. Wakes if food drops below 18.',
    input_schema: { type: 'object', properties: { seconds: { type: 'integer', minimum: 1, maximum: 600 }, until: { type: 'string', enum: ['day', 'night', 'recovered'] }, reason: { type: 'string', description: 'For long daytime waits, explain why darkness is needed or why no useful work is safe.' }, retreat: { type: 'string', description: '"x,y,z": where to run by itself if a fireball comes at you or blows keep falling while you wait (default: some steps away from the spot)' } }, required: ['seconds'] },
  },
];
