import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DecisionConfig } from './reflex/decision.ts';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA = process.env.MC_DATA_ROOT || path.join(ROOT, 'data');   // logs, and what the player remembers

export interface Config {
  host: string;
  port: number;
  version: string;                  // of Minecraft, or "auto" to ask the server
  name: string;                     // of the player, unless join says otherwise
  callSeconds: number;              // a call that takes longer is answered, and its action goes on
  reflexes: boolean;                // fight back, flee, eat, leave lava without being told to
  decision: DecisionConfig | null;  // the decision API the reflexes ask; null = they go by rules
  allowCode: boolean;               // offer run_js: code written by the client runs in this process, unrestricted
  protectBuilds: boolean | null;    // never break a block of someone's build; null = on every server but one on this machine
}

// Everything is set by environment variables: an MCP client keeps them next to the command that starts the server.
// (an empty one counts as not set)
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const flag = (name: string) => {
    const v = env[name]?.trim().toLowerCase();
    if (!v) return null;
    if (/^(on|1|true|yes)$/.test(v)) return true;
    if (/^(off|0|false|no)$/.test(v)) return false;
    throw new Error(`${name} must be on or off, not "${env[name]}"`);
  };
  const port = Number(env.MC_PORT || 25565), callSeconds = Number(env.MC_CALL_SECONDS || 50);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`MC_PORT is not a port number: ${env.MC_PORT}`);
  if (!(callSeconds > 0)) throw new Error(`MC_CALL_SECONDS is not a number of seconds: ${env.MC_CALL_SECONDS}`);
  return {
    host: env.MC_HOST || '127.0.0.1', port, version: env.MC_VERSION || '1.21.11', name: env.MC_BOT_NAME || 'McpBot', callSeconds: Math.min(callSeconds, 86_400),
    reflexes: flag('MC_REFLEXES') ?? true, decision: decisionApi(env), allowCode: flag('MC_ALLOW_CODE') ?? false, protectBuilds: flag('MC_PROTECT_BUILDS'),
  };
}

// (no message here repeats a value: the key may have been put in the wrong place)
function decisionApi(env: NodeJS.ProcessEnv): DecisionConfig | null {
  const [url, model, key] = ['MC_DECISION_URL', 'MC_DECISION_MODEL', 'MC_DECISION_KEY'].map(k => env[k]?.trim() ?? '');
  if (!url && !model && !key) return null;
  if (!url || !model) throw new Error(`${url ? 'MC_DECISION_MODEL' : 'MC_DECISION_URL'} is missing: a decision API needs an address and a model`);
  const at = URL.canParse(url) ? new URL(url) : null;
  if (!at || !/^https?:$/.test(at.protocol)) throw new Error('MC_DECISION_URL must be an address that begins with http:// or https://');
  if (at.username || at.password || at.search || at.hash) throw new Error('MC_DECISION_URL must be the bare address: the key belongs in MC_DECISION_KEY');
  if (/\s/.test(key)) throw new Error('MC_DECISION_KEY has a space or a line break in it');
  return { url, model, key };
}

// A server on this machine is taken for one's own world; anywhere else others have built.
export const isLocal = (host: string) => /^(localhost|127(\.\d+){3}|::1)$/i.test(host);
