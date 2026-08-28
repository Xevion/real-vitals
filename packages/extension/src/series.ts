import type { HistorySample } from "./dbus.ts";

export interface Sample {
	/** Unix milliseconds, matching the daemon's history stamps. */
	t: number;
	v: number;
}

/**
 * A time-stamped sample window. Samples arrive irregularly, since the daemon
 * only signals when a value crosses its change threshold, so consumers plot
 * against the timestamp rather than the sample index.
 */
export class Series {
	private samples: Sample[] = [];

	constructor(private windowMs: number) {}

	/** The daemon's retention is hot-reloadable, so the window can move under us. */
	setWindow(windowMs: number): void {
		if (windowMs === this.windowMs) return;
		this.windowMs = windowMs;
		this.trim();
	}

	seed(history: HistorySample[]): void {
		if (history.length === 0) return;

		const cutoff = Date.now() - this.windowMs;
		const seeded = history.filter(([t]) => t >= cutoff).map(([t, v]) => ({ t, v }));
		this.samples = [...seeded, ...this.samples].sort((a, b) => a.t - b.t);
		this.trim();
	}

	push(value: number): void {
		this.samples.push({ t: Date.now(), v: value });
		this.trim();
	}

	/** Samples inside the window, plus the one just outside so the line reaches the left edge. */
	points(): Sample[] {
		return this.samples;
	}

	private trim(): void {
		const cutoff = Date.now() - this.windowMs;
		let keepFrom = 0;
		while (keepFrom + 1 < this.samples.length && (this.samples[keepFrom + 1]?.t ?? 0) < cutoff) {
			keepFrom += 1;
		}
		if (keepFrom > 0) this.samples = this.samples.slice(keepFrom);
	}
}

export type SeedFetcher = (category: string, key: string) => Promise<HistorySample[]>;

/** Owns one Series per graph line, seeded from the daemon once and fed by signals after. */
export class SeriesStore {
	private readonly series = new Map<string, Series>();
	private readonly seeded = new Set<string>();

	constructor(private readonly fetchHistory: SeedFetcher) {}

	push(id: string, windowSecs: number, value: number): void {
		this.ensure(id, windowSecs).push(value);
	}

	get(id: string): Series | null {
		return this.series.get(id) ?? null;
	}

	/** Fills a series from daemon history the first time a graph asks for it. */
	seed(id: string, windowSecs: number, source: { category: string; key: string }): void {
		if (this.seeded.has(id)) return;
		this.seeded.add(id);

		const series = this.ensure(id, windowSecs);
		this.fetchHistory(source.category, source.key)
			.then((history) => series.seed(history))
			.catch((error: Error) => logError(error, "real-vitals: history seed failed"));
	}

	drop(id: string): void {
		this.series.delete(id);
		this.seeded.delete(id);
	}

	private ensure(id: string, windowSecs: number): Series {
		const existing = this.series.get(id);
		if (existing) {
			existing.setWindow(windowSecs * 1000);
			return existing;
		}
		const created = new Series(windowSecs * 1000);
		this.series.set(id, created);
		return created;
	}
}
