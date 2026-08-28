import { describe, expect, it } from "vitest";
import { AdaptiveScale, FixedScale, NoScale, niceBelow, niceCeiling, SnapCeiling } from "../src/scale.ts";

const KIB = 1024;
const MIB = 1024 ** 2;

describe("niceCeiling", () => {
	it("snaps to a {1,2,5} step in binary units", () => {
		expect(niceCeiling(3)).toBe(5);
		expect(niceCeiling(1.5 * KIB)).toBe(2 * KIB);
		expect(niceCeiling(3 * MIB)).toBe(5 * MIB);
		expect(niceCeiling(600 * KIB)).toBe(MIB);
	});

	it("returns the value itself when it already sits on a step", () => {
		expect(niceCeiling(2 * MIB)).toBe(2 * MIB);
		expect(niceCeiling(KIB)).toBe(KIB);
	});

	it.each([
		{ name: "nothing", value: 0 },
		{ name: "a single byte", value: 1 },
		{ name: "a value between steps", value: 7 },
		{ name: "just under a unit", value: 999 },
		{ name: "exactly one unit", value: KIB },
		{ name: "a round hundred", value: 100 * KIB },
		{ name: "a ragged rate", value: 3.3 * MIB },
		{ name: "just under the next unit", value: 900 * MIB },
	])("never crops $name", ({ value }) => {
		expect(niceCeiling(value)).toBeGreaterThanOrEqual(value);
	});

	it("floors at one, so an empty plot does not collapse", () => {
		expect(niceCeiling(0)).toBe(1);
		expect(niceCeiling(-5)).toBe(1);
	});
});

describe("niceBelow", () => {
	it("gives the step under the ceiling, for one interior gridline", () => {
		expect(niceBelow(2 * MIB)).toBe(MIB);
		expect(niceBelow(5 * MIB)).toBe(2 * MIB);
		expect(niceBelow(100 * KIB)).toBe(50 * KIB);
	});

	it("drops a unit when the ceiling is the smallest step in its own", () => {
		expect(niceBelow(KIB)).toBe(500);
	});

	it.each([
		{ name: "the smallest ceiling there is", ceiling: 1 },
		{ name: "a step inside the first unit", ceiling: 5 },
		{ name: "the bottom of a unit", ceiling: KIB },
		{ name: "the second step of a unit", ceiling: 2 * KIB },
		{ name: "the top step of a unit", ceiling: 500 * KIB },
		{ name: "a whole unit up", ceiling: MIB },
		{ name: "a busy link's ceiling", ceiling: 5 * MIB },
	])("lands strictly under $name", ({ ceiling }) => {
		expect(niceBelow(ceiling)).toBeLessThan(ceiling);
	});
});

describe("SnapCeiling", () => {
	const floor = MIB;

	it("rests on its floor while nothing is happening", () => {
		const ceiling = new SnapCeiling(floor);
		const { max, nice } = ceiling.step(0, 16);
		expect(nice).toBe(floor);
		expect(max).toBeCloseTo(floor);
	});

	it("rises to cover a new peak at once", () => {
		const ceiling = new SnapCeiling(floor);
		const { max, nice } = ceiling.step(3 * MIB, 16);
		expect(nice).toBe(5 * MIB);
		expect(max).toBeGreaterThanOrEqual(3 * MIB);
	});

	it("holds the labelled edge through ordinary fluctuation", () => {
		const ceiling = new SnapCeiling(floor);
		ceiling.step(5 * MIB, 16);
		for (let frame = 0; frame < 10; frame += 1) {
			expect(ceiling.step(0, 16).nice).toBe(5 * MIB);
		}
	});

	it("falls back once the peak's envelope has aged out", () => {
		const ceiling = new SnapCeiling(floor);
		ceiling.step(5 * MIB, 16);
		for (let frame = 0; frame < 600; frame += 1) {
			ceiling.step(0, 100);
		}
		expect(ceiling.step(0, 100).nice).toBe(floor);
	});

	it("never crops the trace while the glide is still climbing", () => {
		const ceiling = new SnapCeiling(floor);
		let peak = MIB;
		for (let frame = 0; frame < 40; frame += 1) {
			peak *= 1.4;
			expect(ceiling.step(peak, 16).max).toBeGreaterThanOrEqual(peak);
		}
	});

	it("eases the drawn ceiling down to a lower step instead of dropping onto it", () => {
		const ceiling = new SnapCeiling(floor);
		ceiling.step(20 * MIB, 16);

		let state = ceiling.step(0, 100);
		for (let frame = 0; frame < 2000 && state.nice > floor; frame += 1) {
			state = ceiling.step(0, 100);
		}
		expect(state.nice).toBe(floor);
		expect(state.max).toBeGreaterThan(state.nice);
	});
});

describe("FixedScale", () => {
	it("normalises against its maximum", () => {
		const scale = new FixedScale(100);
		expect(scale.fractionOf(25)).toBe(0.25);
	});

	it("clamps outside the range", () => {
		const scale = new FixedScale(100);
		expect(scale.fractionOf(-5)).toBe(0);
		expect(scale.fractionOf(180)).toBe(1);
	});

	it("reads empty until a capacity is known", () => {
		const scale = new FixedScale(0);
		expect(scale.fractionOf(500)).toBe(0);
		scale.setMax(1000);
		expect(scale.fractionOf(500)).toBe(0.5);
	});
});

describe("AdaptiveScale", () => {
	it("reads against its floor while the value is under it", () => {
		const scale = new AdaptiveScale(MIB, 20_000);
		expect(scale.fractionOf(256 * KIB, 16)).toBeCloseTo(0.25);
	});

	it("fills to full on a value above the current ceiling", () => {
		const scale = new AdaptiveScale(MIB, 20_000);
		expect(scale.fractionOf(50 * MIB, 16)).toBe(1);
	});

	it("ages the ceiling on wall-clock time, not on sample count", () => {
		const byFrames = new AdaptiveScale(MIB, 20_000);
		byFrames.fractionOf(50 * MIB, 16);
		for (let frame = 0; frame < 100; frame += 1) {
			byFrames.fractionOf(MIB, 100);
		}

		const byOneStep = new AdaptiveScale(MIB, 20_000);
		byOneStep.fractionOf(50 * MIB, 16);
		expect(byFrames.fractionOf(MIB, 0)).toBeCloseTo(byOneStep.fractionOf(MIB, 10_000), 5);
	});

	it("recovers toward full as a stale ceiling decays", () => {
		const scale = new AdaptiveScale(MIB, 20_000);
		scale.fractionOf(50 * MIB, 16);
		const early = scale.fractionOf(4 * MIB, 1000);
		const later = scale.fractionOf(4 * MIB, 20_000);
		expect(later).toBeGreaterThan(early);
		expect(later).toBeLessThanOrEqual(1);
	});
});

describe("NoScale", () => {
	it("reports no meter at all", () => {
		expect(new NoScale().fractionOf()).toBe(0);
	});
});
