// SharePot Perp: what one chain's site adds to the shared pages (perp.ts, perp-history.ts, perp-me.ts). On Base every
// hook here does nothing and the pages behave as they always have; the Solana build swaps in sperp-ext.ts
// (vite.sperp.config.ts), which adds the vaults, the user lead before each close and the next close forecast.
// Keep the two files' exports identical.
import type { St, Tier } from "./perp-core";

/** What is typed in the order panel: the tier picked and the amount (null = nothing valid typed). */
export type OrderDraft = { tier: Tier; amount: bigint | null };
/** Reads that go with the pool's own; resolves when done and never throws. */
export const loadExtra = async (_st: St): Promise<void> => {};
/** Called when something read on its own arrives later (the pages re-render). */
export const onExtra = (_fn: () => void): void => {};
/** From when the site sends no request for the open close (null: the shared rule, a margin before the bell). */
export const lockFrom = (_st: St): number | null => null;
/** The words for that lock: the order button, the order note, the positions note (null: the shared ones). */
export const lockTexts = (_st: St): { btn: string; note: string; pos: string } | null => null;
/** Both sides' exposure at the open close, when there is a better forecast than "held + entries waiting". */
export const closeExposure = (_st: St): { L: number; S: number } | null => null;
/** After a close time shown for a close still ahead: until when requests for it are taken (HTML; "" = until the bell). */
export const deadlineNote = (_cutoff: number, _now: number): string => "";
/** The latest moment a request for the close at `cutoff` is taken (the bell itself here). */
export const requestEnd = (cutoff: number): number => cutoff;
/** The pool's composition: chips for positions that are ours besides the treasury; whether the treasury chip is shown. */
export const poolChips = (_st: St): string => "";
export const treasuryShown = (_st: St): boolean => true;
/** A card after the pool's card. */
export const forecastCard = (_st: St, _draft: OrderDraft): string => "";
/** A replacement for the rules list's item `i` (HTML), or null. */
export const rule = (_st: St, _i: number): string | null => null;
/** A line under the order preview for an entry of `net` tokens in `tier` (HTML; "" = none). */
export const previewAlt = (_st: St, _tier: Tier, _net: bigint): string => "";
/** The last settled close's tile, when this chain names it otherwise (null: "Last settled close" and its date). */
export const lastCloseTile = (_st: St): { label: string; sub: string; sub2: string } | null => null;
/** /me: a card after the wallet's positions (HTML with id="pmex", "" = none) and rows for its history. */
export type MeRow = { ts: number; pool: string; place: string; what: string; detail: string; tx: string | null };
export const meExtra = async (_who: string): Promise<{ card: string; rows: MeRow[] } | null> => null;
