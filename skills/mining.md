---
name: mining
description: how to find and mine ores safely: ore heights, stairs/tunnels, caves, lava safety
---
# Mining
- Ores by height (1.18+): coal Y 0-190 (peak ~95), copper -16..112 (peak ~48), iron everywhere below 72 (peaks ~16 and in mountains), gold -64..32 (badlands: everywhere), redstone -64..16, lapis -64..64 (peak 0), diamond -64..16 (peak ~-59).
- `find` lists ore positions in loaded chunks even underground; `collect` will path/dig to them. If the path fails, dig a staircase: dig a 1x2 region stepping down diagonally (e.g. dig x,y,z to x,y+1,z, then x+1,y-1,z to x+1,y,z ...).
- Never dig the block directly under your feet. Watch the observation hazards line for lava; place cobblestone over lava if needed.
- Deepslate (below Y 0) is slower to mine; ores there are deepslate_*_ore (collect handles both).
- Bring: pickaxes, food, torches, blocks to bridge (dirt/cobblestone), and a crafting table, a furnace and about 8 logs, so you can make new pickaxes and smelt down there. "missing <something>_log" when crafting usually means no crafting table nearby and no planks.
- Long mining trips fill the inventory with cobblestone/deepslate/tuff/dirt. Before it is full, store them in a chest of your own or keep only 64 cobblestone; tossed items next to you are picked up again when you walk over them.
- A chest does not open when a solid block is directly above it: place chests with air above (underground, dig the block above first).
- Do not craft with a completely full inventory: the result can fall on the ground. Free a few slots first.
- Underground there is no day or night: keep mining; seal the tunnel with cobblestone only to rest at low HP.
- A mining goal with a target ("576 diamonds", "until I say stop") is not finished by one batch, a report, a death or nightfall: after respawning or sleeping, go straight back to the mine and continue, without waiting for a new instruction.
