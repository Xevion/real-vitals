import type { Scale } from "./scale.ts";
import { type ResponseSet, Signal, type Surface } from "./smoothing.ts";

/** Bar movement below this is invisible, so it does not count as animating. */
const LEVEL_EPSILON = 1 / 1024;

/** Everything that decides how one quantity behaves once it is on screen. */
export interface MetricProfile {
	responses: ResponseSet;
	/** Samples kept for the median stage, which drops single-tick spikes outright. */
	medianWindow: number;
	/** Distance, in the metric's own units, below which a surface has arrived. */
	epsilon: number;
}

/** One quantity and how it reads: `at(surface)` per speed, `fraction` for a bar. */
export class Metric {
	private readonly signal: Signal;
	private level = 0;

	constructor(
		profile: MetricProfile,
		private readonly scale: Scale,
	) {
		this.signal = new Signal(profile.responses, profile.medianWindow, profile.epsilon);
	}

	sample(value: number): void {
		this.signal.sample(value);
	}

	/** Steps every surface and re-derives the bar fraction. False once settled. */
	advance(dtMs: number): boolean {
		const moving = this.signal.advance(dtMs);
		const level = this.scale.fractionOf(this.signal.at("bar"), dtMs);
		// An adaptive ceiling moves the bar after the value itself has stopped.
		const drifting = Math.abs(level - this.level) > LEVEL_EPSILON;
		this.level = level;
		return moving || drifting;
	}

	at(surface: Surface): number {
		return this.signal.at(surface);
	}

	get fraction(): number {
		return this.level;
	}

	get raw(): number {
		return this.signal.raw;
	}
}

/** Busy percentage: quick on the bar, deliberately unhurried in the digits. */
export const CPU_PROFILE: MetricProfile = {
	responses: {
		text: { riseMs: 420, fallMs: 700 },
		detail: { riseMs: 560, fallMs: 900 },
		bar: { riseMs: 90, fallMs: 160 },
		plot: { riseMs: 0, fallMs: 0 },
	},
	medianWindow: 7,
	epsilon: 0.02,
};

/** Memory moves slowly and in steps; nothing here needs to be quick. */
export const MEMORY_PROFILE: MetricProfile = {
	responses: {
		text: { riseMs: 900, fallMs: 900 },
		detail: { riseMs: 1100, fallMs: 1100 },
		bar: { riseMs: 220, fallMs: 220 },
		plot: { riseMs: 0, fallMs: 0 },
	},
	medianWindow: 5,
	epsilon: 1024 ** 2,
};

/**
 * Throughput, network or disk. Rising fast keeps it current; falling slowly
 * stops it thrashing between the burst rate and the idle ticks between bursts.
 */
export const RATE_PROFILE: MetricProfile = {
	responses: {
		text: { riseMs: 260, fallMs: 950 },
		detail: { riseMs: 340, fallMs: 1200 },
		bar: { riseMs: 70, fallMs: 320 },
		plot: { riseMs: 0, fallMs: 0 },
	},
	medianWindow: 5,
	epsilon: 512,
};

/** Free space, sampled every few seconds; smoothing only softens the step. */
export const CAPACITY_PROFILE: MetricProfile = {
	responses: {
		text: { riseMs: 1200, fallMs: 1200 },
		detail: { riseMs: 1400, fallMs: 1400 },
		bar: { riseMs: 600, fallMs: 600 },
		plot: { riseMs: 0, fallMs: 0 },
	},
	medianWindow: 3,
	epsilon: 1024 ** 2,
};

/**
 * Metrics created on demand, one per key, so per-interface and per-mount rows
 * smooth like the totals instead of being read raw off the last signal.
 */
export class MetricGroup {
	private readonly metrics = new Map<string, Metric>();

	constructor(
		private readonly profile: MetricProfile,
		private readonly makeScale: () => Scale,
	) {}

	sample(key: string, value: number): void {
		this.ensure(key).sample(value);
	}

	at(key: string, surface: Surface): number {
		return this.metrics.get(key)?.at(surface) ?? 0;
	}

	advance(dtMs: number): boolean {
		let moving = false;
		for (const metric of this.metrics.values()) {
			if (metric.advance(dtMs)) moving = true;
		}
		return moving;
	}

	/** Drops keys absent from the latest sample, since it carries the whole set. */
	retain(keys: Iterable<string>): void {
		const live = new Set(keys);
		for (const key of [...this.metrics.keys()]) {
			if (!live.has(key)) this.metrics.delete(key);
		}
	}

	drop(key: string): void {
		this.metrics.delete(key);
	}

	private ensure(key: string): Metric {
		const existing = this.metrics.get(key);
		if (existing) return existing;
		const created = new Metric(this.profile, this.makeScale());
		this.metrics.set(key, created);
		return created;
	}
}
