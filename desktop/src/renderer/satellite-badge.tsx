// R16: a satellite worker's host badge on its row (left column, worker menu, Settled): the host icon and
// `<machine>/<folder>`, the name cut with an ellipsis (the icon never is); offline adds an amber dot, gone a red one and
// strikes the name. The words are its tooltip and accessible name (UI-01: an icon with a tooltip, no text label).
import type { SubagentRowView } from "../contract";
import { Icon } from "./icons";
import { satelliteBadgeText } from "./satellites-text";

export function SatelliteBadge({ satellite, lang, className = "" }: { satellite: SubagentRowView["satellite"]; lang?: string | null; className?: string }) {
  if (!satellite) return null;
  const words = satelliteBadgeText(satellite, lang);
  return (
    <span className={`sat-badge ${satellite.state} ${className}`.trim()} data-state={satellite.state} title={words} aria-label={words} role="img">
      <Icon name="host" size={10} />
      <span className="sat-badge-name" aria-hidden="true">{satellite.place}</span>
      {satellite.state !== "live" && <span className="sat-badge-dot" aria-hidden="true" />}
    </span>
  );
}
