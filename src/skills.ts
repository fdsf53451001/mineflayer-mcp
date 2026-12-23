import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { ROOT } from './config.ts';

export interface Skill { name: string; description: string; body: string }

// Notes on the game: skills/*.md with frontmatter (name, description). The client is told the index with the
// read_skill tool and asks for the text it needs.
export function loadSkills(dir = path.join(ROOT, 'skills')): Skill[] {
  const out: Skill[] = [];
  let files: string[] = [];
  try { files = readdirSync(dir).filter(f => f.endsWith('.md')).sort(); } catch { return out; }
  for (const f of files) {
    const text = readFileSync(path.join(dir, f), 'utf8').replaceAll('\r\n', '\n');
    const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
    const meta: Record<string, string> = {};
    if (m) for (const line of m[1].split('\n')) { const i = line.indexOf(':'); if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
    out.push({ name: meta.name ?? f.replace(/\.md$/, ''), description: meta.description ?? '', body: (m ? m[2] : text).trim() });
  }
  return out;
}
