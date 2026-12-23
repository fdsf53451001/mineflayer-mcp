import type { Vec3 } from 'vec3';

// Count new terrain, not distance walked. Jumping or pacing between the same
// few blocks must eventually trigger a replan, but detours can lead away from the goal.
export class RouteProgress {
  private visited = new Set<string>();
  private lastNew: number;
  private lastWork: number;

  constructor(start: Vec3, now: number) {
    this.lastNew = this.lastWork = now;
    this.visited.add(start.floored().toString());
  }

  stalled(pos: Vec3, now: number, limit: number, working: boolean): boolean {
    const key = pos.floored().toString();
    if (!this.visited.has(key)) {
      this.visited.add(key);
      this.lastNew = now;
    }
    // Allow a slow dig or pillar, but cap the extension if the plugin stays busy.
    if (working && now - this.lastNew < 30_000) this.lastWork = now;
    return now - Math.max(this.lastNew, this.lastWork) >= limit;
  }
}

// Walking in circles around an inaccessible moving target is not progress.
// Once the target is within range, standing still is a valid way to follow.
export class ApproachProgress {
  private best = Infinity;
  private since = 0;
  private limitMs: number;
  constructor(limitMs = 20_000) { this.limitMs = limitMs; }

  stalled(distance: number, range: number, now: number) {
    if (distance <= range || distance <= this.best - 1) {
      this.best = distance <= range ? Infinity : distance;
      this.since = now;
    }
    return now - this.since >= this.limitMs;
  }
}
