import { describe, expect, it } from "vitest";
import { type ResponseSet, Signal, SURFACES } from "../src/smoothing.ts";

function responses(riseMs: number, fallMs: number): ResponseSet {
	return {
		text: { riseMs, fallMs },
		detail: { riseMs, fallMs },
		bar: { riseMs, fallMs },
		plot: { riseMs, fallMs },
	};
}

/** Rise and fall differ per surface, which is what the asymmetry tests need. */
const ASYMMETRIC: ResponseSet = {
	text: { riseMs: 100, fallMs: 1000 },
	detail: { riseMs: 100, fallMs: 1000 },
	bar: { riseMs: 100, fallMs: 1000 },
	plot: { riseMs: 0, fallMs: 0 },
};

describe("Signal", () => {
	it("primes every surface to the first sample rather than climbing from zero", () => {
		const signal = new Signal(responses(500, 500), 5, 0.01);
		signal.sample(42);

		for (const surface of SURFACES) {
			expect(signal.at(surface)).toBe(42);
		}
	});

	it("drops a lone spike in the median stage", () => {
		const signal = new Signal(responses(500, 500), 5, 0.01);
		for (const value of [10, 10, 10]) {
			signal.sample(value);
		}
		signal.sample(1000);
		signal.advance(100);

		expect(signal.at("text")).toBe(10);
	});

	it("follows a sustained change the median cannot outvote", () => {
		const signal = new Signal(responses(500, 500), 5, 0.01);
		for (const value of [10, 10, 10, 90, 90, 90]) {
			signal.sample(value);
		}
		signal.advance(2000);

		expect(signal.at("text")).toBeGreaterThan(80);
	});

	it("reports the last measurement unfiltered", () => {
		const signal = new Signal(responses(500, 500), 5, 0.01);
		signal.sample(10);
		signal.sample(1000);

		expect(signal.raw).toBe(1000);
	});

	it("rises faster than it falls", () => {
		const rising = new Signal(ASYMMETRIC, 1, 0.001);
		rising.sample(0);
		rising.sample(100);
		rising.advance(100);

		const falling = new Signal(ASYMMETRIC, 1, 0.001);
		falling.sample(100);
		falling.sample(0);
		falling.advance(100);

		// Over the same frame, the climb covers far more of its distance than the fall.
		expect(rising.at("text")).toBeGreaterThan(100 - falling.at("text"));
	});

	it("converges against elapsed time, not against how often it is stepped", () => {
		const stepped = new Signal(responses(500, 500), 1, 0.001);
		stepped.sample(0);
		stepped.sample(100);
		stepped.advance(50);
		stepped.advance(50);

		const whole = new Signal(responses(500, 500), 1, 0.001);
		whole.sample(0);
		whole.sample(100);
		whole.advance(100);

		expect(stepped.at("text")).toBeCloseTo(whole.at("text"), 10);
	});

	it("arrives outright at a surface with no half-life", () => {
		const signal = new Signal(ASYMMETRIC, 1, 0.001);
		signal.sample(0);
		signal.sample(100);
		signal.advance(16);

		expect(signal.at("plot")).toBe(100);
	});

	it("snaps onto the target once inside epsilon and reports itself settled", () => {
		const signal = new Signal(responses(500, 500), 1, 1);
		signal.sample(0);
		signal.sample(100);
		while (signal.advance(100)) {
			// step until nothing is moving
		}

		expect(signal.at("text")).toBe(100);
		expect(signal.advance(100)).toBe(false);
	});

	it("reports movement while any surface is still travelling", () => {
		const signal = new Signal(responses(500, 500), 1, 0.001);
		signal.sample(0);
		signal.sample(100);

		expect(signal.advance(16)).toBe(true);
	});

	it("keeps only the newest samples in the median window", () => {
		const signal = new Signal(responses(500, 500), 3, 0.01);
		for (const value of [100, 100, 100, 5, 5, 5]) {
			signal.sample(value);
		}
		signal.advance(5000);

		expect(signal.at("text")).toBeCloseTo(5, 0);
	});
});
