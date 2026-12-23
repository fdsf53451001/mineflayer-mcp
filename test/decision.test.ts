import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DecisionApi } from '../src/reflex/decision.ts';
import { loadConfig } from '../src/config.ts';

// A System One server that keeps the last request and answers with what it is given.
async function serve(t: any, status: number, body: string) {
  const got: any = {};
  const server = createServer((req, res) => {
    let text = '';
    req.on('data', d => { text += d; }).on('end', () => { Object.assign(got, { path: req.url, key: req.headers.authorization, body: JSON.parse(text) }); res.writeHead(status).end(body); });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return { got, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
}
const stop = { stop: { type: 'noul' as const, instructions: 'Stop?' } };

test('a question goes out as System One wants it, with the key, whatever the end of the address', async t => {
  const { got, url } = await serve(t, 200, '{"answers":{"stop":{"type":"noul","noul":0.7}}}');
  for (const at of [url, `${url}/`, `${url}/systemone`]) {
    const { answers } = await new DecisionApi({ url: at, model: 'jev-latest', key: 'k' }).ask({ event: 'hurt' }, stop);
    assert.equal(answers.stop.noul, 0.7);
    assert.deepEqual(got, { path: '/v1/systemone', key: 'Bearer k', body: { model: 'jev-latest', state: { event: 'hurt' }, questions: stop } });
  }
  await new DecisionApi({ url, model: 'nimble', key: '' }).ask({}, stop);
  assert.equal(got.key, undefined);
});

test('what goes wrong is told in words, without the key', async t => {
  const ask = async (status: number, body: string) => new DecisionApi({ url: (await serve(t, status, body)).url, model: 'm', key: 'sesame' }).ask({}, stop).then(() => '', e => String(e.message));
  assert.match(await ask(401, 'bad key'), /^HTTP 401: bad key$/);
  assert.match(await ask(200, '<html>'), /no System One answer/);
  assert.match(await ask(200, '{"answers":{}}'), /no System One answer/);
  assert.match(await ask(200, '{"answers":{"stop":{"type":"refusal"}}}'), /no System One answer/);
  assert.match(await ask(401, 'wrong key: Bearer sesame'), /wrong key: Bearer \*\*\*/);
  assert.doesNotMatch(await ask(401, `${'x'.repeat(196)}sesame`), /xs/);   // (cut in the middle of the key)
  assert.match(await new DecisionApi({ url: 'http://127.0.0.1:1/v1', model: 'm', key: '' }).ask({}, stop).then(() => '', e => e.message), /fetch failed \(.+\)/);
});

test('settings: address and model come together, and by default there is no decision API', () => {
  assert.equal(loadConfig({}).decision, null);
  assert.deepEqual(loadConfig({ MC_DECISION_URL: 'http://localhost:11434/v1', MC_DECISION_MODEL: 'nimble' }).decision, { url: 'http://localhost:11434/v1', model: 'nimble', key: '' });
  const wrong = (env: any) => { try { loadConfig(env); return ''; } catch (err: any) { return String(err.message); } };
  assert.match(wrong({ MC_DECISION_URL: 'http://localhost:11434/v1' }), /MC_DECISION_MODEL is missing/);
  assert.match(wrong({ MC_DECISION_MODEL: 'nimble' }), /MC_DECISION_URL is missing/);
  for (const [url, key] of [['sesame', ''], ['localhost:11434/v1', ''], ['http://me:sesame@x/v1', ''], ['http://x/v1?key=sesame', ''], ['http://x/v1#sesame', ''], ['http://x/v1', 'ses ame'], ['http://x/v1', 'sesame\nmore']]) {
    const text = wrong({ MC_DECISION_URL: url, MC_DECISION_MODEL: 'm', MC_DECISION_KEY: key });
    assert.match(text, /^MC_DECISION_(URL|KEY)/); assert.doesNotMatch(text, /ses/);   // (what may be a key is not repeated)
  }
  assert.match(wrong({ MC_PORT: 'x' }), /MC_PORT/);
  assert.match(wrong({ MC_CALL_SECONDS: 'x' }), /MC_CALL_SECONDS/);
  assert.match(wrong({ MC_PROTECT_BUILDS: 'enabled' }), /must be on or off/);
  assert.equal(loadConfig({ MC_CALL_SECONDS: '', MC_REFLEXES: 'off' }).reflexes, false);
});

test('a slow answer is not waited for, but the request is let run on, and the next question is asked again', async t => {
  let dropped = false;
  const server = createServer((req, res) => { req.resume(); res.on('close', () => { dropped ||= !res.writableEnded; }); setTimeout(() => res.end('{"answers":{"stop":{"noul":1}}}'), 150); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r)); t.after(() => server.close());
  const slow = new DecisionApi({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, model: 'm', key: '' });
  await assert.rejects(slow.ask({}, stop, 50), /no answer within 0.05 s/);
  assert.equal(slow.resting, true);
  await new Promise(r => setTimeout(r, 250));
  assert.equal(dropped, false);
  assert.equal(slow.resting, true);    // (one that is always late must not be waited for each time)
  await slow.ask({}, stop, 1000);
  assert.equal(slow.resting, false);
});
