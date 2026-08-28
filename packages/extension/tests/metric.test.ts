import { describe, expect, it } from "vitest";
import { CPU_PROFILE, MEMORY_PROFILE, Metric, MetricGroup, RATE_PROFILE } from "../src/metric.ts";
import { AdaptiveScale, FixedScale, NoScale } from "../src/scale.ts";

const MIB = 1024 ** 2;

describe("Metric", () => {
	it("derives its bar fraction from the scale it was given", () => {
		const metric = new Metric(CPU_PROFILE, new FixedScale(100));
		metric.sample(40);
		metric.advance(16);

		expect(metric.fraction).toBeCloseTo(0.4, 3);
	});

	it("reads faster on the bar than in the digits", () => {
		const metric = new Metric(CPU_PROFILE, new FixedScale(100));
		metric.sample(0);
		metric.sample(80);
		metric.advance(120);

		expect(metric.at("bar")).toBeGreaterThan(metric.at("text"));
		expect(metric.at("text")).toBeGreaterThan(metric.at("detail"));
	});

	it("exposes the last measurement unfiltered", () => {
		const metric = new Metric(MEMORY_PROFILE, new NoScale());
		metric.sample(4 * MIB);
		metric.sample(9 * MIB);

		expect(metric.raw).toBe(9 * MIB);
	});

	it("keeps the bar moving after the reading has arrived, while the ceiling drifts", () => {
		const metric = new Metric(RATE_PROFILE, new AdaptiveScale(MIB, 20_000));
		metric.sample(40 * MIB);
		metric.advance(100);
		for (let sample = 0; sample < 5; sample += 1) {
			metric.sample(2 * MIB);
		}
		for (let frame = 0; frame < 60; frame += 1) {
			metric.advance(100);
		}

		const arrived = metric.at("bar");
		const settled = metric.fraction;

		expect(metric.advance(100)).toBe(true);
		expect(metric.at("bar")).toBe(arrived);
		expect(metric.fraction).toBeGreaterThan(settled);
	});

	it("settles once both the reading and the ceiling have arrived", () => {
		const metric = new Metric(CPU_PROFILE, new FixedScale(100));
		metric.sample(0);
		for (let sample = 0; sample < 7; sample += 1) {
			metric.sample(55);
		}
		for (let frame = 0; frame < 500 && metric.advance(100); frame += 1) {
			// step until nothing is moving
		}

		expect(metric.advance(100)).toBe(false);
		expect(metric.fraction).toBeCloseTo(0.55, 3);
	});
});

describe("MetricGroup", () => {
	const group = () => new MetricGroup(RATE_PROFILE, () => new NoScale());

	it("reads zero for a key it has never seen", () => {
		expect(group().at("wlan0", "detail")).toBe(0);
	});

	it("creates a metric on first sample and smooths it like a total", () => {
		const metrics = group();
		metrics.sample("wlan0", 5 * MIB);

		expect(metrics.at("wlan0", "text")).toBe(5 * MIB);
	});

	it("advances every key it holds", () => {
		const metrics = group();
		metrics.sample("wlan0", 0);
		metrics.sample("eth0", 0);
		metrics.sample("wlan0", 8 * MIB);

		expect(metrics.advance(16)).toBe(true);
	});

	it("drops keys absent from the latest sample", () => {
		const metrics = group();
		metrics.sample("wlan0", 5 * MIB);
		metrics.sample("eth0", 3 * MIB);
		metrics.retain(["wlan0"]);

		expect(metrics.at("wlan0", "text")).toBe(5 * MIB);
		expect(metrics.at("eth0", "text")).toBe(0);
	});

	it("drops a single key on request", () => {
		const metrics = group();
		metrics.sample("wlan0", 5 * MIB);
		metrics.drop("wlan0");

		expect(metrics.at("wlan0", "text")).toBe(0);
	});

	it("keeps per-key state independent", () => {
		const metrics = group();
		metrics.sample("wlan0", 0);
		metrics.sample("eth0", 0);
		metrics.sample("wlan0", 10 * MIB);
		metrics.advance(200);

		expect(metrics.at("wlan0", "text")).toBeGreaterThan(0);
		expect(metrics.at("eth0", "text")).toBe(0);
	});
});
