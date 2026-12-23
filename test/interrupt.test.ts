import { Vec3 } from 'vec3';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventBus } from '../src/body/events.ts';

test('an abort during sneak preparation prevents a late placement click', async () => {
  const { placeAgainst } = await import('../src/actions/build.ts');
  const { Vec3 } = await import('vec3');
  const ac = new AbortController();
  let clicks = 0;
  const ctx = {
    signal: ac.signal,
    check: () => ac.signal.throwIfAborted(),
    bot: {
      setControlState() {},
      waitForTicks: async () => ac.abort(new Error('cancelled')),
      _placeBlockWithOptions: async () => { clicks++; },
    },
  } as unknown as import('../src/actions/runtime.ts').ActionContext;
  await assert.rejects(placeAgainst(ctx, { name: 'barrel' }, new Vec3(1, 0, 0)), /cancelled/);
  assert.equal(clicks, 0);
});

test('timeouts fail while death and disconnect interrupt even when work ignores abort', async () => {
  const { ActionRunner } = await import('../src/actions/runtime.ts');
  const { Vec3 } = await import('vec3');
  await Promise.all((['death', 'disconnect', 'timeout'] as const).map(async kind => {
    const events = new EventBus();
    const bot = {
      entity: { position: new Vec3(0, 64, 0) }, health: 20, food: 20,
      inventory: { items: () => [], slots: [] }, clearControlStates() {},
    };
    const body = { bot, events } as unknown as import('../src/body/body.ts').Body;
    const runner = new ActionRunner(body, {} as import('../src/memory.ts').Memory,
      { write() {} } as unknown as import('../src/util/log.ts').Trace);
    const result = runner.run('build', {}, () => new Promise<string>(() => {}), kind === 'timeout' ? 10 : 2000);
    if (kind !== 'timeout') events.emit(kind, 'action invalidated');
    const outcome = await result;
    if (kind === 'timeout') {
      assert.equal(outcome.code, 'TIMEOUT');
      assert.equal(outcome.interrupted, undefined);
      assert.equal(outcome.ok, false);
      assert.match(outcome.text, /^FAILED:.*timed out/);
    } else {
      assert.equal(outcome.code, 'INTERRUPTED');
      assert.equal(outcome.interrupted, 'action invalidated');
    }
    assert.equal(runner.busy, false);
  }));
});

test('a replaced or paused action cannot start after the preceding snapshot settles', async () => {
  const { ActionRunner } = await import('../src/actions/runtime.ts');
  const { Vec3 } = await import('vec3');
  const events = new EventBus();
  const bot = {
    entity: { position: new Vec3(0, 64, 0) }, health: 20, food: 20,
    inventory: { items: () => [], slots: [] }, clearControlStates() {},
  };
  const body = { bot, events } as unknown as import('../src/body/body.ts').Body;
  const runner = new ActionRunner(body, {} as import('../src/memory.ts').Memory,
    { write() {} } as unknown as import('../src/util/log.ts').Trace);
  const started: string[] = [];
  const run = (name: string) => runner.run(name, {}, async () => { started.push(name); return name; });
  const first = run('first');
  const stale = run('stale');
  const paused = run('paused');
  runner.interrupt('paused from console');
  const latest = run('latest');
  const results = await Promise.all([first, stale, paused, latest]);
  assert.deepEqual(started, ['first', 'latest']);
  assert.deepEqual(results.map(r => r.interrupted), ['replaced by stale', 'replaced by paused', 'paused from console', undefined]);
  assert.equal(runner.busy, false);
});

test('coordinates of a saved place are valid only on its own server and in its own dimension', async () => {
  const { goTo } = await import('../src/actions/movement.ts');
  const at = (server: string) => ({ body: { server }, bot: { game: { dimension: 'the_nether' } }, memory: { data: { places: { bed: { server: 'a:1', dim: 'overworld' } } } } }) as unknown as import('../src/actions/runtime.ts').ActionContext;
  await assert.rejects(goTo(at('a:1'), { place: 'bed' }), /bed is in overworld/);
  await assert.rejects(goTo(at('b:1'), { place: 'bed' }), /no remembered place/);
});

