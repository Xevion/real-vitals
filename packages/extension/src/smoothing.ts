/**
 * Where a value is rendered, each surface at its own speed.
 *
 * `detail` (tooltip and menu) runs slower than `text`, not faster: it shows an
 * extra significant figure, and a finer digit moves more often.
 */
export type Surface = "text" | "detail" | "bar" | "plot";

export const SURFACES: readonly Surface[] = ["text", "detail", "bar", "plot"];

/**
 * Exponential response as half-lives in milliseconds.
 *
 * Rise and fall differ because rates are bursty: a starting download should
 * register at once, but the reading must not collapse between bursts.
 */
export interface Response {
	/** Half-life while the value climbs toward the target. */
	riseMs: number;
	/** Half-life while it falls back. */
	fallMs: number;
}

export type ResponseSet = Record<Surface, Response>;

/** Fraction of the remaining distance closed over `dtMs` at this half-life. */
function closure(halfLifeMs: number, dtMs: number): number {
	if (halfLifeMs <= 0) return 1;
	return 1 - 2 ** (-dtMs / halfLifeMs);
}

function median(samples: number[]): number {
	const sorted = [...samples].sort((a, b) => a - b);
	const mid = sorted.length >> 1;
	if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
	return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

/**
 * One measured quantity, tracked at every surface's speed at once.
 *
 * `sample` and `advance` are deliberately separate: a fixed per-sample weight
 * is only a time constant if samples arrive on a clock, so convergence runs
 * against elapsed time instead. A median stage ahead of it drops lone spikes.
 */
export class Signal {
	private readonly window: number[] = [];
	private readonly levels: Record<Surface, number>;
	private target = 0;
	private latest = 0;
	private primed = false;

	constructor(
		private readonly responses: ResponseSet,
		private readonly medianWindow: number,
		/** Distance, in this signal's own units, below which a surface has arrived. */
		private readonly epsilon: number,
	) {
		this.levels = { text: 0, detail: 0, bar: 0, plot: 0 };
	}

	/** The last value as measured, unfiltered. */
	get raw(): number {
		return this.latest;
	}

	sample(value: number): void {
		this.latest = value;
		this.window.push(value);
		if (this.window.length > this.medianWindow) this.window.shift();
		this.target = median(this.window);

		if (this.primed) return;
		this.primed = true;
		for (const surface of SURFACES) {
			this.levels[surface] = this.target;
		}
	}

	/** Steps every surface toward the target. False once they have all arrived. */
	advance(dtMs: number): boolean {
		let moving = false;
		for (const surface of SURFACES) {
			const level = this.levels[surface];
			const distance = this.target - level;
			if (Math.abs(distance) <= this.epsilon) {
				this.levels[surface] = this.target;
				continue;
			}
			const response = this.responses[surface];
			this.levels[surface] = level + distance * closure(distance > 0 ? response.riseMs : response.fallMs, dtMs);
			moving = true;
		}
		return moving;
	}

	at(surface: Surface): number {
		return this.levels[surface];
	}
}
