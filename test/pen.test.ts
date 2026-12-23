import test from 'node:test';
import assert from 'node:assert/strict';
import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { inspectPen } from '../src/perception/room.ts';
import { lure } from '../src/actions/animals.ts';
import type { ActionContext } from '../src/actions/runtime.ts';

const gate = new Vec3(0, 64, 2);
function fixture(otherOpen: boolean) {
  return {
    entities: {
      1: { id: 1, name: 'sheep', position: new Vec3(2, 64, 2) },
      2: { id: 2, name: 'sheep', position: new Vec3(-1, 64, 2) },
    },
    blockAt(p: Vec3) {
      const edge = p.y === 64 && p.x >= 0 && p.x <= 4 && p.z >= 0 && p.z <= 4
        && (p.x === 0 || p.x === 4 || p.z === 0 || p.z === 4);
      const isGate = edge && p.z === 2;
      return {
        name: isGate ? 'oak_fence_gate' : edge ? 'oak_fence' : 'air',
        getProperties: () => ({ facing: 'east', open: p.equals(gate) || otherOpen }),
        boundingBox: edge ? 'block' : 'empty',
      };
    },
  } as unknown as Bot;
}

test('pen preview counts only enclosed animals and checks other open gates', () => {
  const pen = inspectPen(fixture(false), gate);
  assert.equal(pen.cells?.size, 9);
  assert.deepEqual([...pen.ids!], [1]);
  assert.match(pen.text, /sheep×1/);
  const leak = inspectPen(fixture(true), gate);
  assert.equal(leak.cells, undefined);
  assert.match(leak.text, /NOT closed/);
});

test('lure refuses a leaking pen or outside target before interacting', async () => {
  const args = { gate, animal: 'sheep', x: 2, y: 64, z: 2 };
  await assert.rejects(lure({ bot: fixture(true) } as ActionContext, args), /inside a flat pen/);
  await assert.rejects(lure({ bot: fixture(false) } as ActionContext, { ...args, x: -2 }), /inside a flat pen/);
});
