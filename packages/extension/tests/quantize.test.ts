import { describe, expect, it } from "vitest";
import {
	axisLabel,
	BytesQuantizer,
	DETAIL_BYTES,
	DETAIL_PERCENT,
	DETAIL_RATE,
	format,
	PANEL_BYTES,
	PANEL_PERCENT,
	PercentQuantizer,
	StickyText,
	splitBytes,
} from "../src/quantize.ts";

const KIB = 1024;
const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

describe("splitBytes", () => {
	it("keeps a mantissa below one whole unit", () => {
		expect(splitBytes(0)).toEqual([0, 0]);
		expect(splitBytes(1023)).toEqual([1023, 0]);
		expect(splitBytes(KIB)).toEqual([1, 1]);
		expect(splitBytes(1.5 * MIB)).toEqual([1.5, 2]);
	});

	it("clamps a negative count rather than reporting a negative unit", () => {
		expect(splitBytes(-500)).toEqual([0, 0]);
	});

	it("stops at the largest known unit", () => {
		const [, unit] = splitBytes(1024 ** 7);
		expect(unit).toBe(5);
	});
});

describe("BytesQuantizer", () => {
	it.each([
		{ name: "two figures, compact units", quantizer: PANEL_BYTES, value: 1.5 * KIB, text: " 1.5K" },
		{ name: "three figures, spelled out", quantizer: DETAIL_BYTES, value: 1.5 * KIB, text: "1.50 KiB" },
		{ name: "a whole unit at three figures", quantizer: DETAIL_BYTES, value: GIB, text: "1.00 GiB" },
		{ name: "a suffixed rate", quantizer: DETAIL_RATE, value: 2 * MIB, text: "2.00 MiB/s" },
	])("spends its significant figures on the mantissa: $name", ({ quantizer, value, text }) => {
		expect(quantizer.band(value).text).toBe(text);
	});

	it("counts whole bytes below one kibibyte", () => {
		expect(PANEL_BYTES.band(999).text).toBe(" 999B");
		expect(PANEL_BYTES.band(0).text).toBe("   0B");
	});

	it("settles onto the coarser step when rounding crosses into it", () => {
		// 9.97 wants "10.0", which belongs to the two-digit step, so it prints "10".
		expect(PANEL_BYTES.band(9.97 * KIB).text).toBe("  10K");
	});

	it.each([
		{ name: "nothing", value: 0 },
		{ name: "raw bytes", value: 900 },
		{ name: "one decimal place", value: 5 * KIB },
		{ name: "two whole digits", value: 12 * MIB },
		{ name: "three whole digits", value: 300 * GIB },
	])("holds its column at $name", ({ value }) => {
		expect(PANEL_BYTES.band(value).text).toHaveLength(5);
	});

	it.each([
		{ name: "nothing", value: 0 },
		{ name: "a single byte", value: 1 },
		{ name: "just under a unit", value: 999 },
		{ name: "exactly one unit", value: KIB },
		{ name: "a value between steps", value: 1500 },
		{ name: "a value that rounds into the coarser step", value: 9.97 * KIB },
		{ name: "a round hundred", value: 100 * KIB },
		{ name: "just under a unit boundary", value: 1023 * MIB },
		{ name: "a ragged size", value: 7.77 * GIB },
	])("renders $name inside a band that contains it", ({ value }) => {
		for (const quantizer of [PANEL_BYTES, DETAIL_BYTES]) {
			const band = quantizer.band(value);
			expect(band.lo).toBeLessThanOrEqual(value);
			expect(band.hi).toBeGreaterThanOrEqual(value);
		}
	});

	it("reports a band wide enough to span a unit boundary", () => {
		const band = PANEL_BYTES.band(1.02 * GIB);
		expect(band.text).toBe(" 1.0G");
		expect(band.lo).toBeLessThan(GIB);
		expect(band.hi).toBeGreaterThan(GIB);
	});

	it("distinguishes formattings by id", () => {
		expect(PANEL_BYTES.id).not.toBe(DETAIL_BYTES.id);
		expect(new BytesQuantizer({ figures: 2, long: false, width: 5 }).id).toBe(PANEL_BYTES.id);
	});
});

describe("PercentQuantizer", () => {
	it("clamps to the zero-to-one-hundred range", () => {
		expect(PANEL_PERCENT.band(-12).text).toBe("  0%");
		expect(PANEL_PERCENT.band(140).text).toBe("100%");
	});

	it("holds the requested decimals", () => {
		expect(PANEL_PERCENT.band(43.4).text).toBe(" 43%");
		expect(DETAIL_PERCENT.band(43.44).text).toBe("43.4%");
	});

	it("sizes to content when given no width", () => {
		expect(new PercentQuantizer(0).band(7).text).toBe("7%");
	});
});

describe("axisLabel", () => {
	it("spells a snapped ceiling with a whole mantissa", () => {
		expect(axisLabel(10 * MIB, "/s")).toBe("10 M/s");
		expect(axisLabel(2 * KIB)).toBe("2 K");
		expect(axisLabel(500)).toBe("500 B");
	});
});

describe("format", () => {
	it("renders once, with no state to hold", () => {
		expect(format(PANEL_PERCENT, 50)).toBe(" 50%");
	});
});

describe("StickyText", () => {
	const at = (now: { ms: number }) => () => now.ms;

	it("holds its text while the value stays inside the band", () => {
		const now = { ms: 0 };
		const sticky = new StickyText(PANEL_PERCENT, 0.4, 350, at(now));

		expect(sticky.text(50)).toBe(" 50%");
		now.ms = 10_000;
		expect(sticky.text(50.4)).toBe(" 50%");
	});

	it("holds across the boundary while the value is within slack", () => {
		const now = { ms: 0 };
		const sticky = new StickyText(PANEL_PERCENT, 0.4, 350, at(now));

		sticky.text(50);
		now.ms = 10_000;
		// The band is 49.5..50.5; slack extends the hold to 49.1..50.9.
		expect(sticky.text(50.8)).toBe(" 50%");
		expect(sticky.text(51.2)).toBe(" 51%");
	});

	it("holds a reading through a change of unit, since the band spans the boundary", () => {
		const now = { ms: 0 };
		const sticky = new StickyText(PANEL_BYTES, 0.4, 350, at(now));

		expect(sticky.text(1.02 * GIB)).toBe(" 1.0G");
		now.ms = 10_000;
		expect(sticky.text(1000 * 1024 ** 2)).toBe(" 1.0G");
	});

	it("caps how often the text may change, which slack alone cannot", () => {
		const now = { ms: 0 };
		const sticky = new StickyText(PANEL_PERCENT, 0.4, 350, at(now));

		expect(sticky.text(10)).toBe(" 10%");
		now.ms = 100;
		// A climbing value crosses band after band, each crossing genuine.
		expect(sticky.text(20)).toBe(" 10%");
		now.ms = 340;
		expect(sticky.text(30)).toBe(" 10%");
		now.ms = 360;
		expect(sticky.text(40)).toBe(" 40%");
	});

	it("restarts the dwell from the change, not from the last read", () => {
		const now = { ms: 0 };
		const sticky = new StickyText(PANEL_PERCENT, 0.4, 350, at(now));

		sticky.text(10);
		now.ms = 400;
		expect(sticky.text(20)).toBe(" 20%");
		now.ms = 600;
		expect(sticky.text(30)).toBe(" 20%");
	});
});
