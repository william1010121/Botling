import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Logger from "./logger";

/** The shared runtime has no service of its own: only the log sink. Add a Layer here only for a service with a lifetime. */
export const appRuntime = ManagedRuntime.make(Logger.layer);
