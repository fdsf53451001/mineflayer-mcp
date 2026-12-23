// The decision API: a small model that answers typed questions with probabilities within a fraction of a second, over
// the System One protocol (POST {url}/systemone), which TypeSafe, OpenRouter, Ollama and others speak.
// The reflexes ask it whether what has just happened is worth stopping for, and what to do about it.
export interface DecisionConfig { url: string; model: string; key: string }
export type Question = { type: 'noul'; instructions: string } | { type: 'choice'; instructions: string; criteria: Record<string, string> };
export interface Answer { noul?: number; choice?: string; probabilities?: Record<string, number> }

export const PATIENCE = 3000;    // an answer that comes later than this is about a moment that has passed
const REST = 30_000;      // after a failure nothing is asked for so long: waiting for nothing costs more than rules do
const LOADING = 60_000;   // but the request itself is let run on: a local model stops loading when its question is dropped

// what the reflexes ask, whatever has happened
export const questions = (criteria: Record<string, string>): Record<string, Question> => ({
  stop: { type: 'noul', instructions: 'A Minecraft player is busy with current_action when the event happens. Should it stop the current action right now? Yes only if continuing is riskier or less useful than reacting (e.g. being attacked while weak, a new dangerous mob like a creeper, a player giving a new instruction). No if current_action already deals with the event (e.g. it is already fighting the mob that hurt it) or the event is minor.' },
  react: { type: 'choice', instructions: 'What should the player do immediately about the event?', criteria },
});

export class DecisionApi {
  readonly model: string;
  readonly at: string;      // where it is, for messages
  private key: string;
  private restUntil = 0;
  constructor(cfg: DecisionConfig) {
    this.model = cfg.model; this.key = cfg.key;
    this.at = `${cfg.url.replace(/\/+$/, '').replace(/\/systemone$/, '')}/systemone`;
  }
  get resting() { return Date.now() < this.restUntil; }

  async ask(state: Record<string, unknown>, asked: Record<string, Question>, patience = PATIENCE): Promise<{ answers: Record<string, Answer>; ms: number }> {
    const start = Date.now(), reply = this.send(state, asked);
    reply.catch(() => {});
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error(`no answer within ${patience / 1000} s`)), patience); });
    try {
      const answers = await Promise.race([reply, late]);
      this.restUntil = 0;
      return { answers, ms: Date.now() - start };
    }
    catch (err) { this.restUntil = Date.now() + REST; throw err; }
    finally { clearTimeout(timer); }
  }

  private async send(state: Record<string, unknown>, asked: Record<string, Question>): Promise<Record<string, Answer>> {
    try {
      const res = await fetch(this.at, {
        method: 'POST', headers: { 'content-type': 'application/json', ...(this.key ? { authorization: `Bearer ${this.key}` } : {}) },
        body: JSON.stringify({ model: this.model, state, questions: asked }), signal: AbortSignal.timeout(LOADING + 5000),
      });
      const text = await res.text(), shown = this.masked(text);
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${shown.slice(0, 200)}`);
      let answers: Record<string, Answer> | undefined;
      try { answers = JSON.parse(text).answers; } catch { /* told below */ }
      for (const [name, q] of Object.entries(asked)) {
        const a = answers?.[name];
        if (q.type === 'noul' ? !Number.isFinite(a?.noul) : typeof a?.choice !== 'string') throw new Error(`no System One answer in the reply (is the address right?): ${shown.slice(0, 120)}`);
      }
      return answers!;
    } catch (err: any) { throw new Error(this.masked(`${err?.message ?? err}${err?.cause ? ` (${err.cause.code ?? err.cause.message})` : ''}`)); }
  }
  // (a service may repeat the key in its answer, as it is or escaped)
  private masked(text: string) {
    const forms = this.key ? [this.key, JSON.stringify(this.key).slice(1, -1), this.key.replaceAll('/', '\\/'), encodeURIComponent(this.key)] : [];
    return forms.reduce((t, k) => t.replaceAll(k, '***'), text);
  }

  // Does it answer, and how fast? A made-up question as long as the real ones, another one each time: a server may
  // know a repeated one by heart.
  async probe(patience = LOADING) {
    const mobs = Array.from({ length: 40 }, (_, i) => `zombie ${3 + (i * 7 + Date.now()) % 60}m ${['N', 'E', 'S', 'W'][i % 4]} (${100 + i},64,${200 - i})`);
    return this.ask({
      event: 'took 4 damage (hp 9/20, unknown cause)', current_action: 'collect({"block":"oak_log","count":20}) for 12s', health: '9/20, lost 8 in the last 5 s over 2 hit(s)',
      observation: `self: (100,64,200) overworld plains | hp 9/20 food 15/20 | holding stone_axe | armor - time: night entities: ${mobs.join('; ')}`.padEnd(3000, ' oak_log 12m N (104,66,188);').slice(0, 3000),
    }, questions({ continue: 'keep doing the current action; the event does not matter enough', replan: 'stop and let the one who plans think about the new situation', fight_zombie: 'fight the zombie 3m away (weapon: stone_axe)',
      flee_zombie: 'run 16 blocks away from the zombie', leave: 'leave this spot: walk about 10 blocks away from where it stands', eat: 'eat bread (food 15/20)' }), patience);
  }
}
