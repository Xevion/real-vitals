import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HistorySample } from "../src/dbus.ts";
import { Series, SeriesStore } from "../src/series.ts";
import { harness } from "./harness/gjs.ts";

const START = 1_700_000_000_000;

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(START);
});

afterEach(() => {
	vi.useRealTimers();
});

describe("Series", () => {
	it("stamps each sample with the time it arrived", () => {
		const series = new Series(60_000);
		series.push(10);
		vi.setSystemTime(START + 5_000);
		series.push(20);

		expect(series.points()).toEqual([
			{ t: START, v: 10 },
			{ t: START + 5_000, v: 20 },
		]);
	});

	it("keeps the last sample from outside the window so the line reaches the edge", () => {
		const series = new Series(10_000);
		series.push(1);
		vi.setSystemTime(START + 5_000);
		series.push(2);
		vi.setSystemTime(START + 30_000);
		series.push(3);

		const points = series.points();
		expect(points.map((point) => point.v)).toEqual([2, 3]);
		expect(points[0]?.t).toBeLessThan(Date.now() - 10_000);
	});

	it("trims immediately when the retention window shrinks under it", () => {
		const series = new Series(60_000);
		series.push(1);
		vi.setSystemTime(START + 40_000);
		series.push(2);
		vi.setSystemTime(START + 50_000);
		series.push(3);

		series.setWindow(5_000);
		expect(series.points().map((point) => point.v)).toEqual([2, 3]);
	});

	it("leaves the window alone when it has not changed", () => {
		const series = new Series(60_000);
		series.push(1);
		series.setWindow(60_000);

		expect(series.points()).toHaveLength(1);
	});

	it("merges seeded history in timestamp order", () => {
		const series = new Series(60_000);
		vi.setSystemTime(START + 10_000);
		series.push(30);

		const history: HistorySample[] = [
			[START, 10],
			[START + 5_000, 20],
		];
		series.seed(history);

		expect(series.points().map((point) => point.v)).toEqual([10, 20, 30]);
	});

	it("drops seeded history older than the window", () => {
		const series = new Series(10_000);
		vi.setSystemTime(START + 60_000);
		series.seed([
			[START, 1],
			[START + 55_000, 2],
		]);

		expect(series.points().map((point) => point.v)).toEqual([2]);
	});

	it("ignores an empty seed", () => {
		const series = new Series(10_000);
		series.push(5);
		series.seed([]);

		expect(series.points()).toHaveLength(1);
	});
});

describe("SeriesStore", () => {
	it("has nothing for an id until something is pushed", () => {
		const store = new SeriesStore(() => Promise.resolve([]));
		expect(store.get("cpu")).toBeNull();
	});

	it("creates a series on first push", () => {
		const store = new SeriesStore(() => Promise.resolve([]));
		store.push("cpu", 60, 42);

		expect(store.get("cpu")?.points()).toEqual([{ t: START, v: 42 }]);
	});

	it("re-applies the retention window on every push, since the daemon can change it", () => {
		const store = new SeriesStore(() => Promise.resolve([]));
		store.push("cpu", 60, 1);
		vi.setSystemTime(START + 40_000);
		store.push("cpu", 60, 2);
		vi.setSystemTime(START + 50_000);
		store.push("cpu", 5, 3);

		expect(
			store
				.get("cpu")
				?.points()
				.map((point) => point.v),
		).toEqual([2, 3]);
	});

	it("seeds from the daemon once per id", async () => {
		const fetchHistory = vi.fn(() => Promise.resolve<HistorySample[]>([[START - 1_000, 7]]));
		const store = new SeriesStore(fetchHistory);

		store.seed("cpu", 60, { category: "cpu", key: "total" });
		store.seed("cpu", 60, { category: "cpu", key: "total" });
		await vi.waitFor(() => expect(store.get("cpu")?.points()).toHaveLength(1));

		expect(fetchHistory).toHaveBeenCalledTimes(1);
		expect(fetchHistory).toHaveBeenCalledWith("cpu", "total");
	});

	it("logs a failed seed rather than letting it escape", async () => {
		const store = new SeriesStore(() => Promise.reject(new Error("daemon went away")));
		store.seed("cpu", 60, { category: "cpu", key: "total" });

		await vi.waitFor(() => expect(harness.errors).toHaveLength(1));
		expect(harness.errors[0]?.message).toContain("history seed failed");
	});

	it("forgets a dropped id, so a remounted key seeds again", async () => {
		const fetchHistory = vi.fn(() => Promise.resolve<HistorySample[]>([]));
		const store = new SeriesStore(fetchHistory);

		store.seed("disk:/mnt", 60, { category: "disk_capacity", key: "/mnt" });
		store.push("disk:/mnt", 60, 1);
		store.drop("disk:/mnt");
		expect(store.get("disk:/mnt")).toBeNull();

		store.seed("disk:/mnt", 60, { category: "disk_capacity", key: "/mnt" });
		await vi.waitFor(() => expect(fetchHistory).toHaveBeenCalledTimes(2));
	});
});
