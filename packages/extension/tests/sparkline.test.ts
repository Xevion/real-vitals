import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axisLabel } from "../src/quantize.ts";
import type { Sample } from "../src/series.ts";
import { type PlotAxis, type PlotSeries, Sparkline } from "../src/sparkline.ts";
import type { RecordingContext } from "./harness/cairo.ts";
import { type FakeDrawingArea, harness } from "./harness/gjs.ts";

const MIB = 1024 ** 2;
const KIB = 1024;
const PADDING = 2;
const START = 1_700_000_000_000;
const WINDOW_SECS = 60;

const RATE_AXIS: PlotAxis = { label: (value: number) => axisLabel(value, "/s"), floor: MIB };

/** The drawing area plus the methods the sparkline adds to it. */
interface Plot extends FakeDrawingArea {
	setTheme(dark: boolean): void;
	setFixedSize(width: number, height: number): void;
	setSeries(series: PlotSeries[], windowSecs: number, zeroBased: boolean, axis?: PlotAxis | null): void;
	vfunc_get_preferred_width(): [number, number];
	vfunc_get_preferred_height(): [number, number];
}

function makePlot(width: number, height: number): Plot {
	const plot = new Sparkline({}) as Plot;
	plot.setFixedSize(width, height);
	plot.surfaceSize = [width, height];
	return plot;
}

/** A flat run of samples across the whole window, which is enough to draw. */
function flat(value: number, side?: "top" | "bottom"): PlotSeries {
	const points: Sample[] = [0, 20_000, 40_000].map((offset) => ({ t: START - 60_000 + offset, v: value }));
	return { points, rgb: [1, 0, 0], side };
}

/** Where the axis line was drawn: the first `moveTo` after the background. */
function axisY(context: RecordingContext): number {
	return Number(context.calls("moveTo")[0]?.args[1]) - 0.5;
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(START);
});

afterEach(() => {
	vi.useRealTimers();
});

describe("Sparkline sizing", () => {
	it("reports the size it was given, since a drawing area has no natural one", () => {
		const plot = makePlot(200, 64);

		expect(plot.vfunc_get_preferred_width()).toEqual([200, 200]);
		expect(plot.vfunc_get_preferred_height()).toEqual([64, 64]);
		expect(plot.relayouts).toBe(1);
	});

	it("repaints on new data only once it is on screen", () => {
		const plot = makePlot(200, 64);
		plot.setSeries([flat(MIB)], WINDOW_SECS, true);
		expect(plot.repaints).toBe(0);

		plot.vfunc_map();
		plot.setSeries([flat(2 * MIB)], WINDOW_SECS, true);
		expect(plot.repaints).toBe(1);
	});

	it("drives its own frames while mapped and lets go when unmapped", () => {
		const plot = makePlot(200, 64);
		plot.vfunc_map();

		const timeline = harness.timelines[0];
		expect(timeline?.running).toBe(true);
		expect(timeline?.repeatCount).toBe(-1);

		plot.vfunc_unmap();
		expect(timeline?.running).toBe(false);
		expect(timeline?.disposed).toBe(true);
	});
});

describe("Sparkline drawing", () => {
	it("draws nothing but its background for a series too short to plot", () => {
		const plot = makePlot(200, 64);
		plot.setSeries([{ points: [{ t: START, v: MIB }], rgb: [1, 0, 0] }], WINDOW_SECS, true);

		expect(plot.paintOnce().calls("fill")).toHaveLength(1);
	});

	it("fills and strokes each plotted series", () => {
		const plot = makePlot(200, 64);
		plot.setSeries([flat(MIB), flat(2 * MIB)], WINDOW_SECS, true);

		const context = plot.paintOnce();
		expect(context.calls("fill")).toHaveLength(3);
		expect(context.calls("stroke").length).toBeGreaterThanOrEqual(2);
	});

	it("carries the last sample out to the right edge", () => {
		const plot = makePlot(200, 64);
		plot.setSeries([flat(MIB)], WINDOW_SECS, true);

		const rightEdge = PADDING + 200 - PADDING * 2;
		expect(
			plot
				.paintOnce()
				.calls("lineTo")
				.map((op) => Number(op.args[0])),
		).toContain(rightEdge);
	});

	it("puts the axis along the bottom for a plot with no unit and no split", () => {
		const plot = makePlot(200, 64);
		plot.setSeries([flat(MIB)], WINDOW_SECS, false);

		const context = plot.paintOnce();
		expect(axisY(context)).toBe(PADDING + (64 - PADDING * 2));
		expect(context.texts()).toEqual([]);
	});
});

describe("Sparkline split plots", () => {
	const height = 100;
	const usable = height - PADDING * 2;

	it("gives the busier direction the larger half", () => {
		const plot = makePlot(200, height);
		plot.setSeries([flat(10 * MIB, "top"), flat(2 * MIB, "bottom")], WINDOW_SECS, true, RATE_AXIS);

		expect(axisY(plot.paintOnce())).toBeGreaterThan(PADDING + usable / 2);
	});

	it("mirrors when the traffic does", () => {
		const plot = makePlot(200, height);
		plot.setSeries([flat(2 * MIB, "top"), flat(10 * MIB, "bottom")], WINDOW_SECS, true, RATE_AXIS);

		expect(axisY(plot.paintOnce())).toBeLessThan(PADDING + usable / 2);
	});

	it("keeps a near-idle half tall enough to still read as a line", () => {
		const plot = makePlot(200, height);
		plot.setSeries([flat(500 * MIB, "top"), flat(0, "bottom")], WINDOW_SECS, true, RATE_AXIS);

		const divider = axisY(plot.paintOnce());
		expect(divider).toBeLessThanOrEqual(PADDING + usable * 0.78 + 1);
		expect(divider).toBeGreaterThanOrEqual(PADDING + usable * 0.22 - 1);
	});

	it("splits evenly when both directions are idle", () => {
		const plot = makePlot(200, height);
		plot.setSeries([flat(0, "top"), flat(0, "bottom")], WINDOW_SECS, true, RATE_AXIS);

		expect(axisY(plot.paintOnce())).toBeCloseTo(PADDING + usable / 2, 0);
	});
});

describe("Sparkline axis labels", () => {
	it("prints the snapped ceiling each half stands for", () => {
		const plot = makePlot(200, 100);
		plot.setSeries([flat(10 * MIB, "top"), flat(2 * MIB, "bottom")], WINDOW_SECS, true, RATE_AXIS);

		expect(plot.paintOnce().texts()).toEqual(["10 M/s", "2 M/s"]);
	});

	it("snaps a ragged peak up to a round number", () => {
		const plot = makePlot(200, 100);
		plot.setSeries([flat(3.3 * MIB)], WINDOW_SECS, true, RATE_AXIS);

		expect(plot.paintOnce().texts()).toEqual(["5 M/s"]);
	});

	it("holds an idle plot at its floor rather than magnifying its own noise", () => {
		const plot = makePlot(200, 100);
		plot.setSeries([flat(4 * KIB)], WINDOW_SECS, true, RATE_AXIS);

		expect(plot.paintOnce().texts()).toEqual(["1 M/s"]);
	});

	it("leaves a graph too short to label as a plain shape", () => {
		const plot = makePlot(200, 20);
		plot.setSeries([flat(10 * MIB)], WINDOW_SECS, true, RATE_AXIS);

		expect(plot.paintOnce().texts()).toEqual([]);
	});

	it("dashes one gridline under the traces", () => {
		const plot = makePlot(200, 100);
		plot.setSeries([flat(10 * MIB)], WINDOW_SECS, true, RATE_AXIS);

		const context = plot.paintOnce();
		expect(context.calls("setDash")[0]?.args[0]).toEqual([2, 3]);
	});

	it("does not inflate its ceiling when the wall clock steps backwards", () => {
		const plot = makePlot(200, 100);
		plot.setSeries([flat(10 * MIB)], WINDOW_SECS, true, RATE_AXIS);
		expect(plot.paintOnce().texts()).toEqual(["10 M/s"]);

		vi.setSystemTime(START - 5_000);
		plot.setSeries([flat(0)], WINDOW_SECS, true, RATE_AXIS);
		expect(plot.paintOnce().texts()).toEqual(["10 M/s"]);
	});

	it("lets go of a stale ceiling while the popup is closed", () => {
		const plot = makePlot(200, 100);
		plot.vfunc_map();
		plot.setSeries([flat(100 * MIB)], WINDOW_SECS, true, RATE_AXIS);
		expect(plot.paintOnce().texts()).toEqual(["100 M/s"]);

		plot.vfunc_unmap();
		plot.setSeries([flat(2 * MIB)], WINDOW_SECS, true, RATE_AXIS);
		expect(plot.paintOnce().texts()).toEqual(["2 M/s"]);
	});
});
