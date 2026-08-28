import { describe, expect, it } from "vitest";
import { LevelBar } from "../src/levelbar.ts";
import type { FakeDrawingArea } from "./harness/gjs.ts";

const WIDTH = 6;
const HEIGHT = 100;
/** Movement finer than this cannot show on a bar this small. */
const REPAINT_STEP = 1 / 128;

/** The drawing area plus the one method the level bar adds to it. */
interface Bar extends FakeDrawingArea {
	setFraction(fraction: number, dtMs: number): boolean;
}

function makeBar(): Bar {
	const bar = new LevelBar({ width: WIDTH, height: HEIGHT }) as Bar;
	bar.surfaceSize = [WIDTH, HEIGHT];
	return bar;
}

/** The filled portion of the last paint, in pixels from the bottom. */
function filledHeight(bar: Bar): number {
	const rects = bar.paintOnce().calls("rectangle");
	// track, fill, peak tick — the fill is absent when the bar is empty.
	return rects.length === 3 ? Number(rects[1]?.args[3]) : 0;
}

describe("LevelBar", () => {
	it("fills bottom-to-top in proportion to its fraction", () => {
		const bar = makeBar();
		bar.setFraction(0.25, 16);

		const rects = bar.paintOnce().calls("rectangle");
		expect(rects[1]?.args).toEqual([0, 75, WIDTH, 25]);
	});

	it("clamps outside the zero-to-one range", () => {
		const over = makeBar();
		over.setFraction(4, 16);
		expect(filledHeight(over)).toBe(HEIGHT);

		const under = makeBar();
		under.setFraction(-1, 16);
		expect(filledHeight(under)).toBe(0);
	});

	it("warms the fill colour as the load rises", () => {
		const greens = [0.05, 0.3, 0.6, 0.8, 1].map((fraction) => {
			const bar = makeBar();
			bar.setFraction(fraction, 16);
			return bar.paintOnce().colorWithAlpha(0.95)?.[1] ?? 0;
		});

		for (let i = 1; i < greens.length; i += 1) {
			expect(greens[i] ?? 0).toBeLessThan(greens[i - 1] ?? 0);
		}
	});

	it("repaints on a change large enough to show", () => {
		const bar = makeBar();
		bar.setFraction(0.2, 16);
		const before = bar.repaints;

		expect(bar.setFraction(0.5, 16)).toBe(true);
		expect(bar.repaints).toBe(before + 1);
	});

	it("skips the repaint for movement finer than a step", () => {
		const bar = makeBar();
		bar.setFraction(0.5, 16);
		const before = bar.repaints;

		expect(bar.setFraction(0.5 + REPAINT_STEP / 4, 16)).toBe(false);
		expect(bar.repaints).toBe(before);
	});

	it("keeps reporting work while the peak tick is still falling", () => {
		const bar = makeBar();
		bar.setFraction(1, 16);

		expect(bar.setFraction(0, 16)).toBe(true);

		let frames = 0;
		while (bar.setFraction(0, 100) && frames < 1000) {
			frames += 1;
		}
		expect(frames).toBeGreaterThan(0);
		expect(frames).toBeLessThan(1000);
	});

	it("draws the peak tick above the fill while the hold decays", () => {
		const bar = makeBar();
		bar.setFraction(1, 16);
		bar.setFraction(0.1, 16);

		const rects = bar.paintOnce().calls("rectangle");
		const fillTop = Number(rects[1]?.args[1]);
		const peakY = Number(rects[2]?.args[1]);
		expect(peakY).toBeLessThan(fillTop);
		expect(rects[2]?.args[3]).toBe(1);
	});

	it("keeps the peak tick inside the bar when the level is empty", () => {
		const bar = makeBar();
		bar.setFraction(0, 16);

		const rects = bar.paintOnce().calls("rectangle");
		expect(rects[1]?.args[1]).toBe(HEIGHT - 1);
	});
});
