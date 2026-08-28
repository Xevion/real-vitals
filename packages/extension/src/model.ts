import type { Quantizer } from "./quantize.ts";
import type { PlotAxis, PlotSide } from "./sparkline.ts";

export type Tone = "neutral" | "down" | "up";

/** Column widths in px. Every numeric reading occupies a fixed column so that a
 *  changing value repaints in place instead of resizing its row. */
export const W_PERCENT = 58;
export const W_BYTES = 86;
export const W_RATE = 98;
export const W_NOTE = 56;
/** Non-numeric text that has no meaningful column; sized to its content. */
export const W_NATURAL = 0;

/**
 * What a cell renders. A live number stays a number so the cell can hold its
 * own sticky state; formatting when the view is built would discard it on
 * every refresh.
 */
export type Readout =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "value"; readonly value: number; readonly quantizer: Quantizer };

export function asText(text: string): Readout {
	return { kind: "text", text };
}

export function asValue(value: number, quantizer: Quantizer): Readout {
	return { kind: "value", value, quantizer };
}

export interface Reading {
	/** Direction glyph rendered in its own coloured label. */
	glyph?: string;
	tone?: Tone;
	readout: Readout;
	width: number;
}

export interface StatRow {
	label: string;
	readings: Reading[];
}

export interface SeriesSpec {
	/** Key into the extension's local sample store. */
	id: string;
	label: string;
	tone: Tone;
	/** Set on all of a section's series to mirror them about a shared divider. */
	side?: PlotSide;
	/** Daemon history to seed from on first use, when one corresponds. */
	seed?: { category: string; key: string };
}

/** Everything the tooltip and the menu need to render one metric, either depth. */
export interface SectionView {
	id: string;
	title: string;
	icon: string;
	summary: Reading[];
	fraction: number | null;
	rows: StatRow[];
	series: SeriesSpec[];
	windowSecs: number;
	/** Rates read honestly against zero; absolute quantities scale to their range. */
	zeroBased: boolean;
	/** Given when the graph's values carry a unit its axis can be labelled in. */
	axis?: PlotAxis;
}
