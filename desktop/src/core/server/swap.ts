// `CoreSwap` cut out of `Core` (core/server.ts): the core hot swap (hot-swap.ts: drain, hand over, take over, cancel) and the
// restart continuation (restart-continuation.ts: prepare, quit variant, cancel). The two flags `swapping` and `restarting`
// live here; `Core.shutdown` reads them. What it borrows from `Core` is the narrow `SwapHost` below (read when a method runs, never in
// the constructor); `Core` forwards the calls.
import type { Core } from "../server";
import { ContractError } from "../../contract";
import { RestartJournal } from "../restart-continuation";
import { discardHandover, drainBots, takeHandover, writeHandover } from "../hot-swap";

/** What `CoreSwap` borrows from `Core`: exactly these members (`Core` passes itself; the type is the narrow interface). */
export type SwapHost = Readonly<Pick<Core, "bots" | "event" | "log" | "options">>;

export class CoreSwap {
  constructor(private readonly host: SwapHost) {}



  /** Drained for a swap: quitting now hands over instead of tidying. */
  swapping = false;

  /** Stops beginning turns, lets those under way finish (or stops them at a tool-call boundary), and writes the handover. */
  async drainForSwap(timeoutMs: number, boundaryMs: number): Promise<{ entries: number; interrupted: string[] }> {
    if (this.swapping) throw new ContractError("conflict", "A core swap is already under way.");
    this.swapping = true;
    this.host.event({ type: "core.swap", phase: "draining" });
    try {
      const result = await drainBots([...this.host.bots.values()], { timeoutMs, boundaryMs, log: (line) => this.host.log(line) });
      writeHandover(this.host.options.dataDir, result.entries);
      this.host.log(`core swap: drained; ${result.entries.length} head(s) handed over, ${result.interrupted.length} stopped mid-turn`);
      this.host.event({ type: "core.swap", phase: "updating" });
      return { entries: result.entries.length, interrupted: result.interrupted };
    } catch (error) {
      this.cancelSwap();
      throw error;
    }
  }

  /** The swap was called off (the new core did not start): this core goes on as before. */
  cancelSwap() {
    discardHandover(this.host.options.dataDir);
    this.swapping = false;
    for (const bot of this.host.bots.values()) bot.holdForSwap(false);
    this.host.event({ type: "core.swap", phase: null });
  }

  adoptSwap() {
    let handover;
    try { handover = takeHandover(this.host.options.dataDir); } catch (error) { this.host.log(`core swap: handover unreadable: ${(error as Error).message}`); return; }
    if (!handover) return;
    this.host.log(`core swap: taking over ${handover.entries.length} head(s) from the previous core`);
    for (const botId of new Set(handover.entries.map((entry) => entry.botId))) {
      const entries = handover.entries.filter((entry) => entry.botId === botId);
      const bot = this.host.bots.get(botId);
      if (!bot) continue;
      try { bot.adoptSwap(entries); } catch (error) { this.host.log(`core swap: ${botId}: ${(error as Error).message}`); }
    }
  }

  /** Ends every turn and head (with their trees) and writes everything out; for quitting. */
  restarting = false;
  prepareRestart() {
    if(this.restarting)throw Error("Restart is already prepared.");
    if(this.swapping)throw Error("A core swap is already in progress.");
    const journal=new RestartJournal(this.host.options.dataDir);
    journal.prepare([...this.host.bots.values()].flatMap(bot=>bot.restartEntries()));
    this.restarting=true;
    for(const bot of this.host.bots.values())bot.holdForSwap(true);
  }
  /** Quit-time variant: arms continuation only if a turn is in flight; never throws, never disturbs an update restart. */
  prepareQuitContinuation(): boolean {
    if(this.restarting||this.swapping)return false;
    if(![...this.host.bots.values()].some(bot=>bot.restartEntries().length))return false;
    try{this.prepareRestart();return true;}
    catch(error){this.host.log(`quit continuation skipped: ${String((error as Error)?.message??error)}`);return false;}
  }
  cancelRestart(){
    if(!this.restarting)return;
    new RestartJournal(this.host.options.dataDir).cancel();this.restarting=false;
    for(const bot of this.host.bots.values())bot.holdForSwap(false);
  }
}
