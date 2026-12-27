const HOUR_MS = 60 * 60_000;

function refuse(tool: string, message: string): never {
  throw new Error(`${tool}: ${message}`);
}

/**
 * `perCaller` calls at a time per caller (one unless given), `processMax` at a time for the process, `perHour` calls an hour per caller.
 * Its own file, without imports, so that emma_review_site can use it and still import nothing that reaches user data (ENG-1034).
 */
export class CallGuard {
  /** Calls running now, by caller. */
  readonly callers = new Map<string, number>();
  inFlight = 0;
  readonly recent = new Map<string, number[]>();
  constructor(readonly tool: string, readonly processMax: number, readonly perHour: number, readonly perCaller = 1) {}

  reset(): void {
    this.callers.clear();
    this.inFlight = 0;
    this.recent.clear();
  }

  /** Takes a slot, or refuses (nothing is called). */
  enter(caller: string, now = Date.now()): void {
    const running = this.callers.get(caller) ?? 0;
    if (running >= this.perCaller) refuse(this.tool, 'another call of yours to this tool is still running. Wait for it to finish, then try again. Nothing was changed.');
    if (this.inFlight >= this.processMax) refuse(this.tool, 'this tool is busy. Try again in a minute. Nothing was changed.');
    const recent = (this.recent.get(caller) ?? []).filter((t) => t > now - HOUR_MS);
    if (recent.length >= this.perHour) {
      const wait = Math.max(1, Math.ceil((recent[0] + HOUR_MS - now) / 1000));
      this.recent.set(caller, recent);
      refuse(this.tool, `you have made ${this.perHour} calls to this tool in the last hour, the most allowed. Try again in ${wait} seconds. Nothing was changed.`);
    }
    recent.push(now);
    this.recent.set(caller, recent);
    this.callers.set(caller, running + 1);
    this.inFlight++;
  }

  leave(caller: string): void {
    const running = (this.callers.get(caller) ?? 0) - 1;
    if (running > 0) this.callers.set(caller, running);
    else this.callers.delete(caller);
    this.inFlight = Math.max(0, this.inFlight - 1);
  }
}
