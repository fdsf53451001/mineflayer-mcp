// Is the decision API set up right? Asks it a made-up question as long as the real ones, and tells what comes back.
//   MC_DECISION_URL=... MC_DECISION_MODEL=... MC_DECISION_KEY=... npm run check-decision
import { loadConfig } from '../src/config.ts';
import { DecisionApi } from '../src/reflex/decision.ts';

try {
  const cfg = loadConfig().decision;
  if (!cfg) throw new Error('MC_DECISION_URL and MC_DECISION_MODEL are not set: the reflexes would go by rules');
  const api = new DecisionApi(cfg);
  console.log(`asking ${cfg.model} at ${api.at} (${cfg.key ? 'with a key' : 'no key'}) ...`);
  await api.probe();                                  // (a local model is loaded with the first question)
  const { answers, ms } = await api.probe(), choice = answers.react.choice!;
  console.log(`OK in ${ms} ms: stop ${answers.stop.noul!.toFixed(2)}, ${choice} ${(answers.react.probabilities?.[choice] ?? 0).toFixed(2)}`);
  if (ms > 1500) console.log('That is slow for a reflex: an answer that takes more than 3 s is not waited for, and the rules decide. Try a smaller model or a hosted service.');
} catch (err: any) { console.error(`FAILED: ${err?.message ?? err}`); process.exitCode = 1; }
