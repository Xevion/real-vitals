const SHORT_UNITS = ["B", "K", "M", "G", "T", "P"];
const LONG_UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];

/** Splits a byte count into a mantissa in [0, 1024) and its 1024-power index. */
export function splitBytes(bytes: number): [number, number] {
	let mantissa = Math.max(0, bytes);
	let unit = 0;
	while (mantissa >= 1024 && unit < SHORT_UNITS.length - 1) {
		mantissa /= 1024;
		unit += 1;
	}
	return [mantissa, unit];
}

/**
 * A rendered string and the range of values it stands for.
 *
 * Holding the band rather than the value survives a change of unit: "1.0G"
 * covers roughly 973M to 1075M, so drift across the 1024M boundary is a no-op.
 */
export interface Band {
	text: string;
	lo: number;
	hi: number;
}

export interface Quantizer {
	/** Stable identity, so a cell can tell when its formatting has been swapped. */
	readonly id: string;
	/** Renders `value`, and the range of values that would render identically. */
	band(value: number): Band;
}

/** Display step holding a mantissa in [0, 1024) to `figures` significant digits. */
function quantum(mantissa: number, figures: number): number {
	const digits = mantissa < 10 ? 1 : mantissa < 100 ? 2 : 3;
	return 10 ** (digits - figures);
}

function decimalsFor(step: number): number {
	return Math.max(0, -Math.round(Math.log10(step)));
}

/** How a byte magnitude is spelled. */
export interface BytesStyle {
	/** Significant figures the mantissa is held to. */
	figures: number;
	/** Spelled-out units ("MiB") rather than compact ones ("M"). */
	long: boolean;
	/** Appended after the unit, e.g. "/s". */
	suffix?: string;
	/** Left-pad to this column count; 0 sizes to content. */
	width?: number;
}

/**
 * Byte magnitude at a fixed number of significant figures. The panel spends
 * two; the detail surfaces spend three and are smoothed harder to compensate.
 */
export class BytesQuantizer implements Quantizer {
	readonly id: string;

	constructor(private readonly style: BytesStyle) {
		this.id = `bytes:${style.figures}:${style.long ? "long" : "short"}:${style.suffix ?? ""}:${style.width ?? 0}`;
	}

	band(value: number): Band {
		const [mantissa, unit] = splitBytes(value);
		const scale = 1024 ** unit;
		const whole = unit === 0;

		// Rounding can cross into the next step's range ("9.97" wants 10.0, which
		// belongs to the coarser step), so settle the step against the result.
		let step = whole ? 1 : quantum(mantissa, this.style.figures);
		let rounded = Math.round(mantissa / step) * step;
		const settled = whole ? 1 : quantum(rounded, this.style.figures);
		if (settled !== step) {
			step = settled;
			rounded = Math.round(mantissa / step) * step;
		}

		const units = this.style.long ? LONG_UNITS : SHORT_UNITS;
		const gap = this.style.long ? " " : "";
		const text = `${rounded.toFixed(decimalsFor(step))}${gap}${units[unit] ?? "B"}${this.style.suffix ?? ""}`;
		return {
			text: text.padStart(this.style.width ?? 0, " "),
			lo: (rounded - step / 2) * scale,
			hi: (rounded + step / 2) * scale,
		};
	}
}

/** Percentage to a fixed number of decimals, e.g. "  7%", "100%", "43.2%". */
export class PercentQuantizer implements Quantizer {
	readonly id: string;

	constructor(
		private readonly width = 4,
		private readonly decimals = 0,
	) {
		this.id = `percent:${width}:${decimals}`;
	}

	band(value: number): Band {
		const step = 10 ** -this.decimals;
		const rounded = Math.round(Math.min(100, Math.max(0, value)) / step) * step;
		return {
			text: `${rounded.toFixed(this.decimals)}%`.padStart(this.width, " "),
			lo: rounded - step / 2,
			hi: rounded + step / 2,
		};
	}
}

/**
 * Holds a rendered string until the value leaves its band and has been on
 * screen long enough to read.
 *
 * `slack` (a fraction of band width) stops a value resting on a boundary from
 * flipping. `dwellMs` caps how often the text changes at all, which slack
 * cannot do: a climbing value crosses band after band, each crossing genuine.
 */
export class StickyText {
	private held: Band | null = null;
	private changedAt = 0;

	/** `now` is injected so the dwell can be tested without a real clock. */
	constructor(
		private readonly quantizer: Quantizer,
		private readonly slack: number,
		private readonly dwellMs: number,
		private readonly now: () => number = Date.now,
	) {}

	text(value: number): string {
		const held = this.held;
		if (held) {
			const margin = (held.hi - held.lo) * this.slack;
			if (value >= held.lo - margin && value <= held.hi + margin) return held.text;
			if (this.now() - this.changedAt < this.dwellMs) return held.text;
		}
		const band = this.quantizer.band(value);
		this.held = band;
		this.changedAt = this.now();
		return band.text;
	}
}

/** Band overshoot a value must clear before its text may move. */
export const SLACK = 0.4;

/**
 * Minimum time a reading stays on screen. Shared by every numeric surface, so
 * the panel and the detail views tick together instead of at their own rates.
 */
export const DWELL_MS = 350;

/** Panel readings: two figures, compact units, fixed columns. */
export const PANEL_BYTES = new BytesQuantizer({ figures: 2, long: false, width: 5 });
export const PANEL_PERCENT = new PercentQuantizer(4);

/** Tooltip and menu: one more figure, spelled out, sized to content. */
export const DETAIL_BYTES = new BytesQuantizer({ figures: 3, long: true });
export const DETAIL_RATE = new BytesQuantizer({ figures: 3, long: true, suffix: "/s" });
export const DETAIL_PERCENT = new PercentQuantizer(0, 1);
/** Whole-percent notes that sit beside a byte figure, e.g. "34%". */
export const NOTE_PERCENT = new PercentQuantizer(0);

/**
 * Compact spelling for a snapped axis ceiling, e.g. "10 M/s". Its mantissa is
 * always whole, so unlike a reading it never needs a decimal place.
 */
export function axisLabel(value: number, suffix = ""): string {
	const [mantissa, unit] = splitBytes(value);
	return `${Math.round(mantissa)} ${SHORT_UNITS[unit] ?? "B"}${suffix}`;
}

/** One-shot rendering, for surfaces with no state to hold. */
export function format(quantizer: Quantizer, value: number): string {
	return quantizer.band(value).text;
}
