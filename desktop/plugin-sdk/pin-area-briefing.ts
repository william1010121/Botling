// The Pin Area plugin writes this suffix and the desktop adapter projects the user's own words.
export const BRIEF = "〔Pin 區現況〕";
const separator = "\n\n" + BRIEF;

export function stripBriefing(text: string): string {
  const at = text.lastIndexOf(separator);
  return at >= 0 ? text.slice(0, at) : text;
}

export const hasBriefing = (text: string): boolean => text.includes(separator);
