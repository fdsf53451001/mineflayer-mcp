import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { wayOutOfLava } from '../src/actions/life.ts';

// a pool one deep (y 0) in a stone floor, open air above it
const world = (lava: (x: number, z: number) => boolean, water: (x: number, z: number) => boolean = () => false) => (p: Vec3) =>
  p.y < 0 || (p.y === 0 && !lava(p.x, p.z)) ? { name: 'stone', boundingBox: 'block' }
    : p.y === 0 ? { name: 'lava', boundingBox: 'empty' } : p.y === 1 && water(p.x, p.z) ? { name: 'water', boundingBox: 'empty' } : { name: 'air', boundingBox: 'empty' };

test('the way out of a lava pool ends on the nearest bank', () => {
  const way = wayOutOfLava(world((x, z) => x >= -1 && x <= 5 && Math.abs(z) <= 5), new Vec3(0, 0, 0))!;
  assert.deepEqual(way.at(-1), new Vec3(-2, 1, 0));
});

test('a dry bank is preferred to one under running water', () => {
  const way = wayOutOfLava(world((x, z) => Math.abs(x) <= 1 && Math.abs(z) <= 5, x => x < -1), new Vec3(0, 0, 0))!;
  assert.deepEqual(way.at(-1), new Vec3(2, 1, 0));
});

test('no bank within reach: no way', () => {
  assert.equal(wayOutOfLava(world(() => true), new Vec3(0, 0, 0)), null);
});
