import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { planCraft } from '../src/actions/craft.ts';

const require = createRequire(import.meta.url);
const registry = require('prismarine-registry')('1.21.11');
const { Recipe } = require('prismarine-recipe')(registry);
function player(items: Record<string, number>) {
  const stacks = Object.entries(items).map(([name, count]) => ({ name, count, type: registry.itemsByName[name].id }));
  return { registry, inventory: { items: () => stacks, slots: [] }, findBlock: () => ({}), recipesAll: (id: number, meta: any) => Recipe.find(id, meta) } as any;
}
const missing = (items: Record<string, number>, want: string) => Object.fromEntries(planCraft(player(items), want, 1).missing);

test('a bed needs wool, not a bed of another colour', () => {
  const m = missing({ oak_planks: 3 }, 'white_bed');
  assert.deepEqual(m, { white_wool: 3 });
});

test('a tool needs ingots, not a block that is itself made of them', () => {
  assert.deepEqual(missing({ stick: 2 }, 'iron_pickaxe'), { iron_ingot: 3 });
});

test('ingots come out of a block of them that is at hand', () => {
  const p = planCraft(player({ stick: 2, iron_block: 1 }), 'iron_pickaxe', 1);
  assert.equal(p.missing.size, 0);
  assert.deepEqual(p.steps.map(s => s.item), ['iron_ingot', 'iron_pickaxe']);
});
