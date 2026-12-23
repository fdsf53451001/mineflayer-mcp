---
name: the_end
description: finding the stronghold, the end portal, crystals and the ender dragon: what works and what kills (read before going to the stronghold)
---
# Stronghold
- 12 eyes of ender (pearl + blaze_powder) and a few spare. `use_item ender_eye` shows the direction; walk 200-300 m and use the next from the side: two lines cross where it lies. It is underground: dig a stair down where the eye goes down. Leave the eyes in a chest until it is found (2 are enough to look).
- Put a bed and a chest with a spare kit beside the end portal and click the bed, before going through.
# The End
- Take: best armour, bow and 30+ arrows, sword, 3 pickaxes (none can be made there), 128+ blocks, 15+ cooked food, water_bucket. A second set of armour in the chest by the portal is worth more than anything else: most deaths there come on the way back to the drops without armour.
- You arrive on a small platform at (100,49,0); the island may need a bridge: 3 wide.
- Endermen: never sweep your view over them. A tunnel 2 high under one layer of end stone keeps them out and is the safe place to think. Aim a bow upward only with none within 8 m.
- The dragon's breath and its fireballs leave a cloud that takes 3-6 health a second for half a minute and also reaches into cells: the observation gives the distance to its edge, and the edge grows for some seconds: keep 5+ m from it, and do not dig in or pick up things inside one. One that opens inside a closed cell must be left at once (the body then digs its way out through its own walls, which costs a few hearts): never begin a cell while a fireball is on its way, and leave one side of it open under the roof if you can. After every shot move on before you think.
- Crystals first (10, on the pillars; they heal the dragon). From open ground 40-60 m from the pillar (tall ones need the distance): `shoot target="x,y+1,z" dry_run=true`, then `shots=1`; look with `find mob=end_crystal`. Two are caged in iron bars: pillar up beside one, wall yourself in on top, feet 4 below the crystal, `attack end_crystal` through the wall, dig down at once.
- Dragon: it lands on the fountain in the middle now and then. The way that has worked without a scratch: a closed cell of end stone, one block wide with a roof, ON the fountain beside its middle pillar (for a pillar at 0,0 stand at x=1 z=0): `build stay=true` with the positions around you while the dragon is far off, then `attack target=ender_dragon seconds=80` again and again: 60 blows in 5 minutes killed it. Farther off (6 m) a cell works too, slower: the `boss health` line shows it falling. Hidden all the time it does not land: open the roof, let it shoot once, step away, close up, wait. Its wings and body throw you far and hurt: do not stand beside it in the open.
- Dead dragon: the portal home opens in the fountain.
