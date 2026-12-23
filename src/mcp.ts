// The Minecraft body as an MCP server (stdio): an MCP client such as Claude Code drives the Mineflayer body directly.
//   claude mcp add minecraft -- node /path/to/src/mcp.ts        (env: MC_HOST, MC_PORT, MC_VERSION, MC_BOT_NAME)
// This file is only the front: it passes every message to a child process (src/mcp-body.ts) that holds the body and the
// tools, and adds one tool of its own, `reload`, which restarts that child from the files on disk and logs the player
// back in. So the body can be changed while the client stays connected.
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BODY = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp-body.ts');
const RELOAD = { name: 'reload', description: 'Restart the body from the source files on disk, after a change to the tools or the actions. The player leaves the world for a few seconds and joins again as before, so call it in a safe spot. The tool list may change.', inputSchema: { type: 'object', properties: {} } };

const toClient = (m: unknown) => process.stdout.write(JSON.stringify(m) + '\n');
const lines = (onLine: (m: any) => void) => { let buf = ''; return (d: string) => { buf += d; for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (!l) continue; let m: any; try { m = JSON.parse(l); } catch { continue; } onLine(m); } }; };

let child: ChildProcess;
let init: any = null;                         // the client's initialize request, replayed to every new child
let joined: any = null;                       // arguments of the join that is in effect, to log back in after a reload
const pending = new Map<string | number, { name?: string; args?: any; list?: boolean }>();   // client requests the child has not answered
const own = new Map<string, (m: any) => void>();                                             // our own requests to the child
let seq = 0;
const ask = (method: string, params: unknown, ms: number) => new Promise<any>((res, rej) => {
  const id = `front-${++seq}`;
  const t = setTimeout(() => { own.delete(id); rej(new Error(`${method} timed out`)); }, ms);
  own.set(id, m => { clearTimeout(t); res(m); });
  child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});

function start() {
  const c = child = spawn(process.execPath, [BODY], { stdio: ['pipe', 'pipe', 'inherit'] });
  c.stdout!.setEncoding('utf8');
  c.stdout!.on('data', lines(m => {
    if (c !== child) return;
    if (typeof m.id === 'string' && own.has(m.id)) { const f = own.get(m.id)!; own.delete(m.id); return f(m); }
    const p = m.id != null ? pending.get(m.id) : undefined;
    if (p) {
      pending.delete(m.id);
      if (p.list && m.result?.tools) m.result.tools.push(RELOAD);
      if (p.name === 'join' && m.result && !m.result.isError) joined = p.args;
      if (p.name === 'leave') joined = null;
    }
    toClient(m);
  }));
  c.on('exit', code => {
    if (c !== child) return;                  // replaced by a reload
    for (const id of pending.keys()) toClient({ jsonrpc: '2.0', id, error: { code: -32603, message: `the body process exited (code ${code}); call reload` } });
    pending.clear();
  });
}

async function reload(): Promise<string> {
  const old = child;
  for (const id of pending.keys()) toClient({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'INTERRUPTED: the body was reloaded' }], isError: true } });
  pending.clear();
  old.stdin!.end();                           // the body logs out and exits on end of input
  await new Promise<void>(res => { const t = setTimeout(() => { old.kill(); res(); }, 3000); old.once('exit', () => { clearTimeout(t); res(); }); });
  start();
  if (init) await ask('initialize', init.params, 20_000);
  const n = (await ask('tools/list', {}, 20_000)).result?.tools?.length;
  toClient({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
  let text = `reloaded: ${n} tools`;
  if (joined) {
    const r = await ask('tools/call', { name: 'join', arguments: joined }, 45_000);
    text += '\n' + (r.result?.content?.[0]?.text ?? JSON.stringify(r.error));
    if (r.result?.isError || r.error) joined = null;
  }
  return text;
}

let reloading: Promise<unknown> = Promise.resolve();
process.stdin.setEncoding('utf8');
process.stdin.on('data', lines(m => void reloading.then(() => {
  if (m.method === 'initialize') init = m;
  if (m.method === 'tools/call' && m.params?.name === 'reload') {
    reloading = reload().then(
      text => toClient({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text }], isError: false } }),
      err => toClient({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: `reload failed: ${err?.message ?? err}; fix the source and call reload again` }], isError: true } }));
    return;
  }
  if (m.id != null && m.method) pending.set(m.id, m.method === 'tools/call' ? { name: m.params?.name, args: m.params?.arguments ?? {} } : { list: m.method === 'tools/list' });
  if (child.exitCode != null || !child.stdin!.writable) {
    if (m.id != null) { pending.delete(m.id); toClient({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: 'the body process is not running; call reload' } }); }
    return;
  }
  child.stdin!.write(JSON.stringify(m) + '\n');
})));
process.stdin.on('end', () => { child.stdin!.end(); setTimeout(() => process.exit(0), 1500); });
start();
