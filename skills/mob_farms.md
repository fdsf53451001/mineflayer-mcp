---
name: mob_farms
description: mob farms / 刷怪塔 (natural-spawn towers, spawner farms): how they work, how to inspect one, what makes them faster
---
# Mob farms (刷怪塔)
## How a natural-spawn tower works
1. **Spawning floors:** wide platforms high in the air, often y 100 to 250, usually with roofs and several floors.
   - Hostile mobs spawn only in total darkness (block light 0), on solid full blocks.
   - Slabs, glass, carpets, leaves and water do not count.
2. **Water channels** on the floors push the mobs to the middle.
3. **Drop shaft:** the mobs fall down a central shaft, usually 1x1 to 2x2.
   - A fall of about 22 blocks leaves zombies and skeletons on 1 to 2 hp, so the player can kill them in one hit.
   - A fall of 40 or more blocks kills them outright.
4. **Kill chamber:** at the bottom. Hoppers under it feed chests, which collect the drops.

So the tower is the tall thing. What stands on the ground is only its bottom part:
- the kill chamber;
- the chests;
- often scaffolding or a ladder going up.

## Inspecting one
1. `look mode=top`: the "tall builds" lines give each tower's extent and height.
2. `look mode=side` through the tower's middle, both axis=x and axis=z. This shows:
   - the shaft;
   - each spawning floor and its water;
   - the bottom.
3. `find` hopper, chest and water near the bottom shows how the drops are collected.
4. Ask the owner how they use it, for example where they stand (AFK) while it runs.
   - Never dig into the farm to look.
   - Never take what is in its chests.

## What makes it faster (check in this order)
1. **Other dark places nearby.**
   - All monsters within 128 blocks of the player share one mob cap.
   - Caves and dark spaces nearby fill that cap, and then the tower gets few mobs.
   - Fix: light up or fill caves within about 128 blocks. Building over ocean or high up helps too.
2. **Where the player stands (AFK).**
   - Mobs spawn only 24 to 128 blocks from the player, and despawn beyond 128.
   - Best spot: under or beside the floors, more than 24 blocks from every floor.
   - Too close: nothing spawns. Too far: nothing spawns either.
3. **Light leaks on the floors.**
   - A torch, glowstone or open side makes the light level above 0, and nothing spawns there.
   - Floors need a roof, or a solid floor above them.
4. **Spawnable area.** More floor area, and more floors stacked about 3 blocks apart, means more mobs.
5. **Mobs not reaching the shaft.**
   - Water must reach the shaft edge; water flows 8 blocks.
   - Open trapdoors at the edge look like solid floor to mobs, so they walk off.
   - Mobs that stand still on a floor block the spawns.
6. **Collection.**
   - Every chest must be fed by a hopper chain.
   - Full chests stop the hoppers, so empty them or add more.

## Doing changes
- It is the owner's farm. Say what you would change and why, and wait for a yes before you break or place anything.
- Bring your own blocks. Darkness matters, so use solid blocks such as cobblestone. Never torches on the floors.
- Creepers spawn there too. Stay away from the kill chamber's mobs, or fight them at range.
