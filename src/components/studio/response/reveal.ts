/** how often a little more of an arriving reply is drawn */
export const REVEAL_TICK_MS = 16

/**
 * How much of a reply is drawn after one more tick. It carries on from what is already on screen (a reply that is still arriving gets
 * longer many times a second, and starting over each time would hold it back until the last word), and takes larger steps the further it
 * is behind, so it never trails the text by more than a moment.
 */
export const nextReveal = (shown: number, total: number): number => Math.min(total, shown + Math.max(3, Math.ceil((total - shown) / 12)))
