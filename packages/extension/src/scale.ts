const NICE_MANTISSAS = [1, 2, 5, 10, 20, 50, 100, 200, 500];

/** Mantissa in [1, 1024) and its 1024-power, mirroring `splitBytes` for a ceiling. */
function split(value: number): [number, number] {
	let mantissa = Math.max(1, value);
	let unit = 0;
	while (mantissa >= 1024) {
		mantissa /= 1024;
		unit += 1;
	}
	return [mantissa, unit];
}

/**
 * Smallest `{1,2,5}×10ⁿ` step, in binary units, at or above `value`. An axis top
 * edge snapped to one of these is a number worth printing, and it only moves
 * when the data crosses a step rather than on every sample.
 */
export function niceCeiling(value: number): number {
	const [mantissa, unit] = split(value);
	const step = NICE_MANTISSAS.find((candidate) => candidate >= mantissa - 1e-9);
	return (step ?? 1024) * 1024 ** unit;
}

/** The step below `ceiling`, for a single interior gridline. */
export function niceBelow(ceiling: number): number {
	const [mantissa, unit] = split(ceiling);
	const scale = 1024 ** unit;
	for (let i = NICE_MANTISSAS.length - 1; i >= 0; i -= 1) {
		const candidate = NICE_MANTISSAS[i] ?? 1;
		if (candidate < mantissa - 1e-9) return candidate * scale;
	}
	return (500 * scale) / 1024;
}

/**
 * A plot axis ceiling that holds still. It rises at once to cover a new peak,
 * and falls only as the peak's envelope ages out, so the labelled edge survives
 * ordinary fluctuation. The drawn value glides between steps; the snapped one
 * is what gets printed.
 */
export class SnapCeiling {
	private envelope: number;
	private current: number;

	constructor(
		private readonly floor: number,
		private readonly halfLifeMs = 8000,
		private readonly glideMs = 120,
	) {
		this.envelope = floor;
		this.current = floor;
	}

	/** Advances one display frame. `max` is what to draw against, `nice` what to label. */
	step(peak: number, dtMs: number): { max: number; nice: number } {
		this.envelope = Math.max(this.floor, peak, this.envelope * 2 ** (-dtMs / this.halfLifeMs));
		const nice = niceCeiling(this.envelope);
		const glide = 1 - 2 ** (-dtMs / this.glideMs);
		// Clamped to the peak so a still-climbing glide never crops the trace.
		this.current = Math.max(peak, this.current + (nice - this.current) * glide);
		return { max: this.current || 1, nice };
	}
}

/** Maps a value onto 0..1 for a bar or meter. */
export interface Scale {
	/** `dtMs` is the elapsed display frame, which lets a scale age its own state. */
	fractionOf(value: number, dtMs: number): number;
}

/** For a quantity that drives a reading but no meter. */
export class NoScale implements Scale {
	fractionOf(): number {
		return 0;
	}
}

/** Normalises against a known maximum: a percentage, or a volume's capacity. */
export class FixedScale implements Scale {
	constructor(private max: number) {}

	/** Capacity is only known once the daemon reports it, and can change. */
	setMax(max: number): void {
		this.max = max;
	}

	fractionOf(value: number): number {
		return this.max > 0 ? Math.min(1, Math.max(0, value / this.max)) : 0;
	}
}

/**
 * Rolling ceiling for quantities with no natural maximum, such as throughput.
 * It ages on wall-clock time, so the fall-off does not track how often the
 * daemon happens to send.
 */
export class AdaptiveScale implements Scale {
	private ceiling: number;

	constructor(
		private readonly floor: number,
		private readonly halfLifeMs: number,
	) {
		this.ceiling = floor;
	}

	fractionOf(value: number, dtMs: number): number {
		this.ceiling = Math.max(this.floor, this.ceiling * 2 ** (-dtMs / this.halfLifeMs), value);
		return value / this.ceiling;
	}
}
