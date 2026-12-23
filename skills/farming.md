---
name: farming
description: wheat/carrot/potato farms (tilling, water, planting, harvesting, bread), animals, other food
---
# Farming
- Seeds:
  - wheat_seeds come from breaking grass (short_grass, tall_grass). Getting about 1 seed takes several grass blocks.
  - Carrots and potatoes come from villages.
- Water: farmland must have water within 4 blocks horizontally, on the same level or one level up. Otherwise it dries out and crops grow slowly.
  - A 9x9 plot with one water block in the center is fully hydrated.
  - Next to a river or lake, farm a strip up to 4 blocks wide along the shore.
  - To make a water source: use a water_bucket (3 iron) on a dug-out hole (use item=water_bucket face=up on the block below the hole). Fill the bucket from any water source block.
- A hoe (wooden_hoe = 2 planks + 2 sticks) is needed for tilling.
- Steps:
  1. `look mode=top` to find water and flat dirt or grass.
  2. `plant from..to seed=wheat_seeds`. It tills and plants every cell in one call.
  3. Do not jump on farmland; it turns back to dirt.
- Growth takes several in-game days. Bone meal (from skeleton bones) speeds a crop up: `use` with item=bone_meal on the crop.
- Harvest: `collect block=wheat count=N` takes only ripe crops (age 7) and replants them.
  - 3 wheat = 1 bread (craft).
  - Use `look mode=layers` to see crop ages.
- Fence the farm against animals (oak_fence: 4 planks + 2 sticks → 3). Light it with torches so mobs do not spawn.
- Animals: breed cows and sheep with wheat, pigs with carrots, chickens with seeds. Keep them fenced.
- Animals follow a player who holds their food (cows/sheep/goats: wheat; pigs: carrot; chickens: seeds) from about 8 blocks away and stop following when it is put away or the player gets too far: the `lure` tool does this (gathers them, walks at their pace). A fence is 1.5 blocks high, animals cannot jump it. For a flat pen, pass `gate` as {x,y,z} to `lure` along with a destination well inside the pen and `count` as the desired total inside. The tool walks out, closes the gate and checks the herd, retrying up to twice. Leave the gate shut when it succeeds. Without `gate`, walk out yourself and use `use` to close the gate.
- Cook meat in a furnace or smoker; one coal cooks 8 items.
