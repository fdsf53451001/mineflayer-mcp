---
name: building
description: houses and structures with build blueprints; choosing and checking a site; materials; shelters
---
# Building

## Workflow for a real building
1. **Site.** Use `find_flat width length` for a level spot near the player or your base. Then `look mode=top` to see trees, water and slopes around it. Leveling: blueprint rows of "." dig blocks out, and a solid floor layer fills holes.
2. **Design.** Write the whole design before gathering, then count the materials per block type. The `build` error also lists anything missing.
   - Planks: 1 log → 4 planks.
   - Glass: smelt sand.
   - Door: 6 planks → 3 doors.
3. **Gather / craft.** Get everything first. One `collect` / `craft` call each with the full count.
   - From nothing, in this order, all before the first wall: logs (about 20 for a 4x4 house) → planks → crafting table → wooden pickaxe → 8 cobblestone → furnace → sand (1 per window pane) → smelt it with planks as fuel → door. Windows left "for later" are the usual reason a house is never finished. A window is glass or glass panes; a trapdoor or planks in the opening is not a window, and the observation's `nearest door:` line counts the glass.
   - Build on the ground `find_flat` gives, away from other buildings: never on top of or against an existing house.
4. **Build** in parts of at most about 300 cells:
   - floor + walls (with door and windows),
   - then the roof,
   - then the interior (torches, bed, table, chest).
5. **Check.** Check the result with `look mode=layers` over the box. Fix only the wrong cells (a small blueprint over just those cells).
6. **Finish before reporting.** A house has a door and windows. When a material runs out mid-build, get more and finish: planks and a door from logs, glass from smelting sand, cobblestone from stone. Do not report a house with a missing door or open wall as done.
7. **Report.** Tell the player the coordinates.

## Blueprint rules (build tool)
- `layers[0]` is the lowest layer, at origin.y. In a layer, row r is z = origin.z + r (south) and character c is x = origin.x + c (east). `look mode=layers` prints the same layout.
- Cell characters:
  - `' '` means "leave as is".
  - `'.'` means "make it air". Use it to clear grass, dirt or leaves inside the house.
- A door goes in its lower cell. Leave the cell above it as `.` or repeat the door character.
- Torches and wall torches need a solid block behind or below them. Put them after the walls in the same blueprint; build places attachments last.
- A roof one layer above the top of the walls closes the house. For stairs roofs use `oak_stairs[facing=...]`; you climb toward facing.

## Example: a 7x7 house (5x5 inside), walls 3 high, door in the south wall
origin = the north-west corner with origin.y = the y of the ground block itself (find_flat's "stand on" y), so the floor layer replaces the ground.
```
palette: {"#":"oak_planks","F":"cobblestone","G":"glass_pane","D":"oak_door[facing=north]","T":"torch[facing=south]"}
layers:
 y0 floor: ["FFFFFFF","FFFFFFF","FFFFFFF","FFFFFFF","FFFFFFF","FFFFFFF","FFFFFFF"]
 y1:       ["#######","#.....#","#.....#","#.....#","#.....#","#.....#","###D###"]
 y2:       ["##GGG##","#T....#","G.....G","G.....G","G.....G","#.....#","###D###"]
 y3:       ["#######","#.....#","#.....#","#.....#","#.....#","#.....#","#######"]
 y4 roof:  ["#######","#######","#######","#######","#######","#######","#######"]
```
That is about 150 planks (≈38 logs), 49 cobblestone, 8 glass panes and 1 door. A "big house" is 9x9 or larger; make it 4 high and add a second room or windows on every side.

## Quick shapes
- Emergency shelter: `build shape=shelter item=cobblestone` (or dirt) with nothing else: closed round your feet in 4 s, 9-10 blocks. `shape=roof`: only a 3x3 roof over your head, open at the sides.
- Light: `place item=torch x z` without y puts it on the ground there; one every 6-7 blocks keeps mobs from spawning.
- Walls or a fence line: shape=walls over a box.
- Coordinates: +x east, -z north, +y up.
