import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { stepBack } from '../src/actions/life.ts';

const world = (open: (x: number, z: number) => boolean, floor = 'stone') => (p: Vec3) =>
  p.y >= 10 ? { name: 'air', boundingBox: 'empty' } : open(p.x, p.z) ? { name: floor, boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' };

test('steps straight away from one mob on open ground', () => {
  const d = stepBack(world(() => true), new Vec3(0.5, 10, 0.5), [new Vec3(2.5, 10, 0.5)])!;
  assert.ok(d.x < -0.9 && Math.abs(d.z) < 0.1);
});
test('never steps off an edge: along the walkway instead, or not at all', () => {
  const bridge = world((_x, z) => z >= -1 && z <= 1);
  const d = stepBack(bridge, new Vec3(0.5, 10, -0.6), [new Vec3(0.5, 10, 1.5)]);
  assert.ok(!d || Math.abs(d.z) < 0.1, JSON.stringify(d));
  assert.equal(stepBack(world((x, z) => x === 0 && z === 0), new Vec3(0.5, 10, 0.5), [new Vec3(2, 10, 0.5)]), null);
});
test('between two mobs it goes out sideways', () => {
  const d = stepBack(world(() => true), new Vec3(0.5, 10, 0.5), [new Vec3(2.5, 10, 0.5), new Vec3(-1.5, 10, 0.5)])!;
  assert.ok(Math.abs(d.z) > 0.9);
});

import { shotsAt } from '../src/actions/life.ts';
const shooting = (from: Vec3, v: Vec3) => ({ entity: { position: new Vec3(0, 10, 0) }, entities: { 1: { name: 'arrow', position: from, velocity: v, isValid: true, height: 0.5 } }, world: { raycast: () => null }, blockAt: () => null }) as any;
test('an arrow flying at the player is seen coming, whatever the scale of its velocity', () => {
  assert.equal(shotsAt(shooting(new Vec3(14, 11.5, 0), new Vec3(-0.0002, 0.00002, 0))).length, 1);
  assert.equal(shotsAt(shooting(new Vec3(14, 11.5, 0), new Vec3(-1.6, 0.1, 0))).length, 1);
});
test('an arrow flying away or past is none', () => {
  assert.equal(shotsAt(shooting(new Vec3(1, 11.5, 0), new Vec3(1.6, 0.1, 0))).length, 0);
  assert.equal(shotsAt(shooting(new Vec3(14, 11.5, 0), new Vec3(-1, 0, 1))).length, 0);
});
