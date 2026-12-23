// Event bus between the body (mineflayer), its reflexes and the MCP client.

export type EventKind =
  | 'chat'          // a player said something (data: from, text, whisper, addressed)
  | 'hurt'          // the bot lost health (data: amount, hp, source)
  | 'death' | 'respawn'
  | 'hostile_near'  // a hostile mob came within range (data: name, dist, id)
  | 'incoming'      // a fireball is in flight toward the bot (data: name, id)
  | 'low_health' | 'hunger' | 'recovery' | 'drowning'
  | 'time'          // dusk / night / dawn
  | 'pickup'        // items picked up (data: item, count)
  | 'disconnect'
  | 'info';         // notes of the server itself

export interface BotEvent {
  kind: EventKind;
  text: string;          // one line, told to the client
  at: number;
  data?: Record<string, any>;
  urgent?: boolean;      // may justify interrupting a running action
}

type Listener = (e: BotEvent) => void;

export class EventBus {
  private log: BotEvent[] = [];
  private listeners: Listener[] = [];
  private cursor = 0;    // index of the first event the client has not been told

  emit(kind: EventKind, text: string, data?: Record<string, any>, urgent = false) {
    const e: BotEvent = { kind, text, at: Date.now(), data, urgent };
    this.log.push(e);
    if (this.log.length > 500) { this.log.splice(0, 250); this.cursor = Math.max(0, this.cursor - 250); }
    for (const l of this.listeners) { try { l(e); } catch (err) { console.error('event listener', err); } }
  }

  on(l: Listener) { this.listeners.push(l); return () => { this.listeners = this.listeners.filter(x => x !== l); }; }

  // events since the client was last told, compacted: repeated pickups merged, at most `max` lines
  drain(max = 14): string[] {
    const fresh = this.log.slice(this.cursor);
    this.cursor = this.log.length;
    const pickups = new Map<string, number>();
    const lines: string[] = [];
    for (const e of fresh) {
      if (e.kind === 'pickup') { pickups.set(e.data!.item, (pickups.get(e.data!.item) ?? 0) + e.data!.count); continue; }
      if (lines[lines.length - 1] === e.text) continue;
      lines.push(e.text);
    }
    if (pickups.size) lines.push('picked up ' + [...pickups].map(([k, v]) => `${k} ×${v}`).join(', '));
    return lines.length > max ? [`(${lines.length - max} older events omitted)`, ...lines.slice(-max)] : lines;
  }

  pending(but: (e: BotEvent) => boolean = () => false): number { return this.log.slice(this.cursor).filter(e => !but(e)).length; }

  recent(ms: number): BotEvent[] { const t = Date.now() - ms; return this.log.filter(e => e.at >= t); }
}
