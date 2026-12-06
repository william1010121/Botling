import type { PilotSnapshot } from "../../contract/pilot";
import { avatarURL, SHAPES, type Eyes } from "../avatars";

// Keep a stable shape for a Pilot project or worker until Core has avatar preferences.
export function pilotAvatar(id: string, role?: PilotSnapshot["project"]["role"], eyes: Eyes = "open") {
  if (role === "main") return avatarURL("circle", eyes);
  if (role === "maintainer") return avatarURL("diamond", eyes);
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return avatarURL(SHAPES[hash % SHAPES.length] ?? "circle", eyes);
}
