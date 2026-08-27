export interface SmootherOptions {
	/** Samples kept for the median stage. */
	window: number;
	/** EMA weight applied to each new median, in (0, 1]. */
	alpha: number;
	/** How far the smoothed value must drift from the shown value before the display moves. */
	deadband: number;
}

/**
 * Three-stage filter producing a readable "what is it right now, really" number.
 *
 * A plain EMA still chases every spike, just late. The median stage discards
 * transient spikes outright rather than averaging them in, the EMA then keeps
 * the result continuous, and the deadband stops the rendered digits from
 * flickering when the smoothed value sits on a rounding boundary.
 */
export class Smoother {
	private readonly samples: number[] = [];
	private readonly options: SmootherOptions;
	private average = 0;
	private shown = 0;
	private primed = false;

	constructor(options: SmootherOptions) {
		this.options = options;
	}

	push(value: number): void {
		this.samples.push(value);
		if (this.samples.length > this.options.window) this.samples.shift();

		const median = this.median();
		if (!this.primed) {
			this.average = median;
			this.shown = median;
			this.primed = true;
			return;
		}

		this.average += this.options.alpha * (median - this.average);
		if (Math.abs(this.average - this.shown) >= this.options.deadband) this.shown = this.average;
	}

	/** Deadbanded value intended for text. */
	get display(): number {
		return this.shown;
	}

	/** Continuous smoothed value, without the deadband, for graphics. */
	get smoothed(): number {
		return this.average;
	}

	private median(): number {
		const sorted = [...this.samples].sort((a, b) => a - b);
		const mid = sorted.length >> 1;
		if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
		return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
	}
}
