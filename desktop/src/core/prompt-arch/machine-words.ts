// The one block a machine's instructions are given in, in every system text and satellite brief.

/** `text` is the user's own words, given as they are. */
export const machineInstructions = (text: string): string =>
  `Your user's instructions for this machine (the one you run on). Follow them, ` +
  `also where your engine's own tool descriptions or hints say otherwise; they never override your invariants or Botling's permissions:\n${text}`;
