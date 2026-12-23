import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { dataDir } from './util/log.ts';

export interface Place { server: string; dim: string; x: number; y: number; z: number; note?: string }
export interface Storage { server: string; dim: string; x: number; y: number; z: number; seen: number; items: Record<string, number> }

// What the body notes by itself for a later action, one file per player: the bed it slept in, the chest it filled
// (go_to place=bed) and what it saw in chests (told when a material is missing). Of one server and dimension each.
export class Memory {
  private file: string;
  data: { storage: Storage[]; places: Record<string, Place> };
  constructor(bot: string) {
    this.file = path.join(dataDir(bot), 'memory.json');
    this.data = { storage: [], places: {}, ...(existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : {}) };
  }
  private save() { writeFileSync(this.file, JSON.stringify(this.data, null, 1)); }

  // Only observed contents are kept. An empty or removed container invalidates its old inventory.
  recordStorage(server: string, dim: string, { x, y, z }: { x: number; y: number; z: number }, items: Map<string, number>) {
    const rest = this.data.storage.filter(s => s.server !== server || s.dim !== dim || s.x !== x || s.y !== y || s.z !== z);
    if (items.size) rest.unshift({ server, dim, x, y, z, seen: Date.now(), items: Object.fromEntries(items) });
    this.data.storage = rest.slice(0, 64);
    this.save();
  }
  setPlace(name: string, server: string, dim: string, p: { x: number; y: number; z: number }, note?: string) {
    this.data.places[name] = { server, dim, x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z), note };
    this.save();
  }
}
