import test from 'node:test';
import assert from 'node:assert/strict';
import { walkOnly } from '../src/actions/movement.ts';

test('an interrupted walk that ends late does not leave the next action with its movements', () => {
  const usual = { canDig: true, scafoldingBlocks: [1], allow1by1towers: true };
  const pf = { movements: usual as any, setMovements(m: any) { this.movements = m; } };
  const bot = { pathfinder: pf } as any;
  const endFirst = walkOnly(bot);        // interrupted, still settling
  pf.setMovements(usual);                // the runner starts the next action from the usual movements
  const endSecond = walkOnly(bot);
  const second = pf.movements;
  endFirst();                            // comes late
  assert.equal(pf.movements, second);
  endSecond();
  assert.equal(pf.movements, usual);
  assert.equal(pf.movements.canDig, true);
});
