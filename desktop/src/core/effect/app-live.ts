import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Clock from "./clock";
import * as Config from "./config";
import * as FileSystem from "./file-system";
import * as Logger from "./logger";

export const AppLive = Layer.mergeAll(Clock.layer, Config.layer, FileSystem.layer, Logger.layer);
export const appRuntime = ManagedRuntime.make(AppLive);
