import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waterRoute } from '../src/actions/boat.ts';

test('a route goes around land', () => {
  const land = (x: number, z: number) => x >= 10 && x <= 14 && z > -20;
  const way = waterRoute((x, z) => !land(x, z), { x: 0, z: 0 }, { x: 40, z: 0 });
  assert.ok(way.every(p => !land(p.x, p.z)));
  assert.ok(Math.hypot(way.at(-1)!.x - 40, way.at(-1)!.z) <= 2);
});

test('closed in by land, it ends at the nearest water', () => {
  const way = waterRoute((x, z) => Math.abs(x) <= 10 && Math.abs(z) <= 10, { x: 0, z: 0 }, { x: 40, z: 0 });
  assert.equal(way.at(-1)!.x, 10);
});
