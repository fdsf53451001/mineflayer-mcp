// One action after the other: what becomes of a call that comes while the one before is still going on.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const HERE = import.meta.dirname;
async function player(t: any, env: Record<string, string> = {}, args: any = { name: 'Tester' }, first = (_text: string) => {}, meanwhile = async (_call: (name: string, args?: any) => Promise<string>) => {}) {
  const child = spawn(process.execPath, ['--import', path.join(HERE, 'fake-body.ts'), path.join(HERE, '../src/mcp-body.ts')], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, MC_CALL_SECONDS: '1', MC_HOST: '127.0.0.1', MC_PORT: '1', MC_DATA_ROOT: mkdtempSync(path.join(tmpdir(), 'flow-')), MC_DECISION_URL: '', MC_DECISION_MODEL: '', MC_DECISION_KEY: '', ...env },
  });
  t.after(() => child.kill());
  const waiting = new Map<number, (m: any) => void>();
  let rest = '', id = 0;
  child.stdout.on('data', d => { const ls = (rest += d).split('\n'); rest = ls.pop()!; for (const l of ls) { const m = JSON.parse(l); waiting.get(m.id)?.(m); } });
  child.on('exit', () => { for (const f of waiting.values()) f('the player process ended'); });
  const call = (name: string, args: any = {}) => new Promise<string>(res => {
    waiting.set(++id, m => res(m.result?.content?.[0]?.text ?? JSON.stringify(m)));
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  });
  const joining = call('join', args);
  await meanwhile(call);
  first(await joining);
  return call;
}

test('an action longer than the client waits goes on, and the next call does not push it aside', { timeout: 15_000 }, async t => {
  const call = await player(t);
  assert.match(await call('go_to', { x: 3500, z: 0 }), /^STILL GOING ON/);
  assert.match(await call('dig', { x: 1, y: 2, z: 3 }), /^NOT RUN: the go_to is still going on/);
  for (let i = 0, r = ''; !/walked 3500/.test(r); i++) { assert.ok(i < 5, r); r = await call('wait', { seconds: 1 }); }
  assert.match(await call('dig', { x: 1, y: 2, z: 3 }), /dug it/);
});

test('what follows an action started with wait=false runs after it, with its result', { timeout: 15_000 }, async t => {
  const call = await player(t);
  assert.match(await call('go_to', { x: 700, z: 0, wait: false }), /^STARTED go_to/);
  assert.match(await call('dig', { x: 1, y: 2, z: 3 }), /the go_to you started: [^]*walked 700[^]*dug it/);
});

test('and is not run when that one failed', { timeout: 15_000 }, async t => {
  const call = await player(t);
  await call('go_to', { x: 700, z: -1, wait: false });
  const r = await call('dig', { x: 1, y: 2, z: 3 });
  assert.match(r, /no way there[^]*NOT RUN: this dig call was to follow the go_to/);
});

test('a walk goes on after a fight, but not when that ended in another world', { timeout: 15_000 }, async t => {
  const call = await player(t);
  assert.match(await call('go_to', { x: 400, z: -4 }), /killed 1 hostile[^]*taking up go_to again: OK: walked 400/);
  const r = await call('go_to', { x: 400, z: -3 });
  assert.match(r, /killed 1 hostile/);
  assert.doesNotMatch(r, /taking up go_to again/);
});

test('what cuts a reaction short is answered too: the shield goes up against a creeper that swells beside one who runs', { timeout: 15_000 }, async t => {
  const call = await player(t);
  let r = await call('go_to', { x: 400, z: -5 });
  for (let i = 0; /STILL GOING ON|still going on/.test(r) && i < 6; i++) r = await call('wait', { seconds: 1 });
  assert.match(r, /held the shield up/);
});

test('what begins just when an action has ended is answered too', { timeout: 15_000 }, async t => {
  const call = await player(t);
  assert.match(await call('go_to', { x: 200, z: -6 }), /move_away\(\{"from":"creeper"/);
});

test('an errand is not taken up again when somebody has spoken to the player during the fight, or a player has hit it', { timeout: 15_000 }, async t => {
  const talk = await (await player(t))('go_to', { x: 400, z: -7 });
  assert.match(talk, /come to me/); assert.doesNotMatch(talk, /taking up go_to again/);
  const hit = await (await player(t))('go_to', { x: 400, z: -8 });
  assert.match(hit, /^INTERRUPTED/); assert.doesNotMatch(hit, /taking up go_to again/);
  const off = await (await player(t, { MC_REFLEXES: 'off' }))('go_to', { x: 400, z: -8 });
  assert.match(off, /^INTERRUPTED/); assert.doesNotMatch(off, /taking up go_to again/);
});

test('leave while join still waits for the decision API', { timeout: 15_000 }, async t => {
  const slow = createServer(req => { req.resume(); });
  await new Promise<void>(r => slow.listen(0, '127.0.0.1', r)); t.after(() => { slow.closeAllConnections(); slow.close(); });
  let joined = '';
  const call = await player(t, { MC_DECISION_URL: `http://127.0.0.1:${(slow.address() as AddressInfo).port}/v1`, MC_DECISION_MODEL: 'm' }, undefined, text => { joined = text; }, async call => { await new Promise(r => setTimeout(r, 1500)); assert.match(await call('leave'), /Tester left/); });
  assert.equal(joined, 'join cancelled; not in the world');
  assert.match(await call('observe'), /not in the world|join/);
});

test('find tells ripe crops from growing ones, and a source from flowing water beyond the nearest sample', { timeout: 15_000 }, async t => {
  const call = await player(t);
  assert.match(await call('find', { block: 'wheat' }), /^1 ripe among 12 .*nearest ripe: \(112,64,100\)/);
  assert.match(await call('find', { block: 'water' }), /^nearest water sources: \(119,64,105\)/);
});

test('a skill is read by its name, and a wrong name tells the right ones', { timeout: 15_000 }, async t => {
  const call = await player(t);
  assert.match(await call('read_skill', { name: 'survival' }), /^# Survival/);
  assert.match(await call('read_skill', { name: 'surv' }), /no skill named surv; there are: building, combat/);
});

test('with the reflexes off nothing is done that was not asked for', { timeout: 15_000 }, async t => {
  const call = await player(t, { MC_REFLEXES: 'off' }, undefined, text => assert.match(text, /reflexes: off, you defend yourself/));
  const walk = await call('go_to', { x: 300, z: -3 });   // (a zombie walks up)
  assert.match(walk, /OK: walked 300/);
  assert.doesNotMatch(walk, /defend|reflex|killed/);
});

test('join tells whether the decision API answers', { timeout: 15_000 }, async t => {
  await player(t, {}, undefined, text => assert.match(text, /reflexes: by rules, no decision API is set up/));
  await player(t, { MC_DECISION_URL: 'http://127.0.0.1:1/v1', MC_DECISION_MODEL: 'm' }, undefined, text => assert.match(text, /m at http:\/\/127\.0\.0\.1:1\/v1\/systemone, DOES NOT ANSWER: fetch failed/));
});

test('a wrong setting is told with every call instead of a server that does not start', { timeout: 15_000 }, async t => {
  const call = await player(t, { MC_DECISION_URL: 'http://localhost:11434/v1' }, undefined, text => assert.match(text, /^wrong setting: MC_DECISION_MODEL is missing/));
  assert.match(await call('observe'), /^wrong setting/);
});
