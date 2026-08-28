import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Metric } from "../src/metric.ts";
import { BytesQuantizer, PANEL_BYTES, PercentQuantizer, splitBytes } from "../src/quantize.ts";
import { AdaptiveScale, FixedScale, niceBelow, niceCeiling, SnapCeiling } from "../src/scale.ts";
import { type ResponseSet, Signal } from "../src/smoothing.ts";

const MIB = 1024 ** 2;
const NICE_MANTISSAS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1024];

/** Byte counts across every unit the panel can reach, plus the awkward edges. */
const bytes = fc.oneof(
	fc.double({ min: 0, max: 4096, noNaN: true }),
	fc.double({ min: 0, max: 1024 ** 4, noNaN: true }),
	fc.constantFrom(0, 1, 1023, 1024, 1024 ** 2 - 1, 1024 ** 2, 1024 ** 3),
);

const percent = fc.double({ min: -50, max: 150, noNaN: true });
const frame = fc.double({ min: 1, max: 250, noNaN: true });

function responses(riseMs: number, fallMs: number): ResponseSet {
	return {
		text: { riseMs, fallMs },
		detail: { riseMs, fallMs },
		bar: { riseMs, fallMs },
		plot: { riseMs, fallMs },
	};
}

describe("splitBytes", () => {
	it("holds a mantissa below one whole unit", () => {
		fc.assert(
			fc.property(bytes, (value) => {
				const [mantissa, unit] = splitBytes(value);
				expect(mantissa).toBeGreaterThanOrEqual(0);
				expect(unit === 5 || mantissa < 1024).toBe(true);
			}),
		);
	});

	it("reconstructs the value it was given", () => {
		fc.assert(
			fc.property(bytes, (value) => {
				const [mantissa, unit] = splitBytes(value);
				expect(mantissa * 1024 ** unit).toBeCloseTo(value, 6);
			}),
		);
	});
});

describe.each([
	{ name: "the panel's two figures", quantizer: PANEL_BYTES },
	{ name: "a detail rate's three", quantizer: new BytesQuantizer({ figures: 3, long: true, suffix: "/s" }) },
])("bands at $name", ({ quantizer }) => {
	it("contain the value they rendered", () => {
		fc.assert(
			fc.property(bytes, (value) => {
				const band = quantizer.band(value);
				expect(band.lo).toBeLessThanOrEqual(value);
				expect(band.hi).toBeGreaterThanOrEqual(value);
			}),
		);
	});

	it("never widen past the reading either side of them", () => {
		fc.assert(
			fc.property(bytes, (value) => {
				const band = quantizer.band(value);
				expect(band.lo).toBeLessThan(band.hi);
			}),
		);
	});
});

describe("quantizer bands", () => {
	it("hold a panel reading to its column", () => {
		fc.assert(
			fc.property(bytes, (value) => {
				expect(PANEL_BYTES.band(value).text).toHaveLength(5);
			}),
		);
	});

	it("keep a percentage inside its range whatever it is handed", () => {
		fc.assert(
			fc.property(percent, fc.integer({ min: 0, max: 2 }), (value, decimals) => {
				const band = new PercentQuantizer(0, decimals).band(value);
				const rendered = Number.parseFloat(band.text);
				expect(rendered).toBeGreaterThanOrEqual(0);
				expect(rendered).toBeLessThanOrEqual(100);
			}),
		);
	});
});

describe("axis steps", () => {
	it("never crop the value, and land on a printable step", () => {
		fc.assert(
			fc.property(bytes, (value) => {
				const ceiling = niceCeiling(value);
				expect(ceiling).toBeGreaterThanOrEqual(value);

				const [mantissa] = splitBytes(ceiling);
				expect(NICE_MANTISSAS.some((step) => Math.abs(step - mantissa) < 1e-9)).toBe(true);
			}),
		);
	});

	it("put the gridline strictly under the ceiling it belongs to", () => {
		fc.assert(
			fc.property(bytes, (value) => {
				const ceiling = niceCeiling(value);
				expect(niceBelow(ceiling)).toBeLessThan(ceiling);
				expect(niceBelow(ceiling)).toBeGreaterThan(0);
			}),
		);
	});

	it("keep a held ceiling above the peak it is drawn against", () => {
		fc.assert(
			fc.property(fc.array(fc.tuple(bytes, frame), { minLength: 1, maxLength: 40 }), (steps) => {
				const ceiling = new SnapCeiling(MIB);
				for (const [peak, dtMs] of steps) {
					const { max, nice } = ceiling.step(peak, dtMs);
					expect(max).toBeGreaterThanOrEqual(peak);
					expect(nice).toBeGreaterThanOrEqual(MIB);
				}
			}),
		);
	});
});

describe("scales", () => {
	it("report a fraction of a whole, never outside it", () => {
		fc.assert(
			fc.property(fc.array(fc.tuple(bytes, frame), { minLength: 1, maxLength: 40 }), (steps) => {
				const adaptive = new AdaptiveScale(MIB, 20_000);
				const fixed = new FixedScale(64 * MIB);
				for (const [value, dtMs] of steps) {
					expect(adaptive.fractionOf(value, dtMs)).toBeGreaterThanOrEqual(0);
					expect(adaptive.fractionOf(value, dtMs)).toBeLessThanOrEqual(1);
					expect(fixed.fractionOf(value)).toBeGreaterThanOrEqual(0);
					expect(fixed.fractionOf(value)).toBeLessThanOrEqual(1);
				}
			}),
		);
	});
});

describe("smoothing", () => {
	it("stays between where it started and where it is heading", () => {
		fc.assert(
			fc.property(percent, percent, frame, (from, to, dtMs) => {
				const signal = new Signal(responses(400, 900), 1, 1e-9);
				signal.sample(from);
				signal.sample(to);
				signal.advance(dtMs);

				const level = signal.at("text");
				expect(level).toBeGreaterThanOrEqual(Math.min(from, to));
				expect(level).toBeLessThanOrEqual(Math.max(from, to));
			}),
		);
	});

	it("arrives, and reports itself settled once it has", () => {
		fc.assert(
			fc.property(percent, percent, (from, to) => {
				const signal = new Signal(responses(400, 900), 1, 0.01);
				signal.sample(from);
				signal.sample(to);

				let frames = 0;
				while (signal.advance(100) && frames < 1_000) {
					frames += 1;
				}
				expect(frames).toBeLessThan(1_000);
				expect(signal.at("text")).toBeCloseTo(to, 6);
			}),
		);
	});

	it("drives a bar fraction that is always drawable", () => {
		fc.assert(
			fc.property(fc.array(fc.tuple(percent, frame), { minLength: 1, maxLength: 40 }), (steps) => {
				const metric = new Metric(
					{ responses: responses(400, 900), medianWindow: 5, epsilon: 0.02 },
					new FixedScale(100),
				);
				for (const [value, dtMs] of steps) {
					metric.sample(value);
					metric.advance(dtMs);
					expect(metric.fraction).toBeGreaterThanOrEqual(0);
					expect(metric.fraction).toBeLessThanOrEqual(1);
				}
			}),
		);
	});
});
