---
name: survival
description: staying alive: health, hunger, food sources, night, mobs, dangers (read when hungry, hurt, or before the first night)
---
# Survival basics
- Health regenerates only while food >= 18. Below 7 food you cannot sprint; at 0 you starve. Eat before food drops under ~14 when you have food.
- Food: cooked meat is best (cooked_beef/porkchop 8, cooked_mutton 6, cooked_chicken 6). Raw meat is weak (raw chicken can poison). Bread = 3 wheat. Apples drop from oak leaves. Hunt cows/pigs/sheep/chickens with `attack`, then `smelt` the raw meat (a furnace + any fuel).
- Night (~10 min) spawns zombies, skeletons (shoot arrows), spiders, creepers (explode at ~3 blocks; back off). Options: sleep in a bed (skips night, sets spawn), hide in a shelter (`build` shape=shelter around yourself with dirt/cobblestone), or fight with a sword + armor.
- Light level: mobs spawn in darkness; torches (coal/charcoal + stick) around a base prevent spawns.
- Falling >3 blocks hurts; lava kills fast (never dig straight down; never dig the block you stand on when lava may be below).
- Drowning: air lasts ~15 s underwater; swim up or place a block.
- No trees anywhere nearby (desert, small island): wood only comes from trees, and nothing else (sandstone, cactus) makes tools. Village houses and chests hold planks and logs. Otherwise cross to other land in daylight: swimming at the surface is safe and fast (`go_to` x,z without y swims across). When `explore` reports open water in every direction, pick the direction of known land (memory, places seen earlier) and swim; do not wait out several days on a treeless island.
- On death you drop everything where you died; items normally despawn after 5 minutes in loaded chunks. Distant unloaded areas can preserve drops longer. Check the death location and route before deciding whether to recover them. The place you died is usually where you were working (trees, base, mine): when the respawn point lacks what you need, head back there in daylight rather than exploring at random.
- Creepers: do not let them get close; move_away, or hit then step back. Leaving a shelter in the morning: zombies and skeletons burn only once the sun is up and only under open sky (not at dawn, not under trees), and creepers and spiders never burn. Check the entities in the observation first; with any hostile within ~10 blocks, stay inside until it walks off or burns.
- Enderman: do not look at/attack unless prepared; neutral otherwise. Once one attacks (4.5 per hit) you cannot outrun it: it teleports next to you. Step into water if any is within a few blocks (it takes damage there and teleports away); otherwise `build shape=roof` and fight from under it instead of walking away.
