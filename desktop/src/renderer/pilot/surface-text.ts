import { duelSurface, researchSurface } from "../../contract/pilot-surfaces";
import type { IconName } from "../icons";
import { chatSurface, eventSurface, routinesSurface } from "./surface-data";

export const surfaceTitles = new Map([
  [chatSurface, "對話"], [researchSurface, "Research OS"], [duelSurface, "Design Duel"],
  [eventSurface, "事件中心"], [routinesSurface, "排程"],
]);
export const surfaceIcons = new Map<string, IconName>([
  [chatSurface, "bubble"], [researchSurface, "flask"], [duelSurface, "duel"],
  [eventSurface, "bell"], [routinesSurface, "clock"],
]);
const dateFormat = new Intl.DateTimeFormat("zh-TW", { dateStyle: "short", timeStyle: "short" });
export const timeLabel = (timestamp: string | number) => dateFormat.format(new Date(timestamp));
