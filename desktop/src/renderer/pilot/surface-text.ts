import { duelSurface, researchSurface } from "../../contract/pilot-surfaces";
import { chatSurface, eventSurface, routinesSurface } from "./surface-data";

export const surfaceTitles = new Map([
  [chatSurface, "Chat"], [researchSurface, "Research OS"], [duelSurface, "Design Duel"],
  [eventSurface, "AI Event Center"], [routinesSurface, "Routines"],
]);
const dateFormat = new Intl.DateTimeFormat("zh-TW", { dateStyle: "short", timeStyle: "short" });
export const timeLabel = (timestamp: string | number) => dateFormat.format(new Date(timestamp));
