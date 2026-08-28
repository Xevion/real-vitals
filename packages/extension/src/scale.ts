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
