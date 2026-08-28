import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asValue, type Reading, W_BYTES, W_NATURAL, W_RATE } from "../src/model.ts";
import { DETAIL_RATE } from "../src/quantize.ts";
import { isDarkSurface, ReadingRow, StatGrid, Tooltip } from "../src/widgets.ts";
import { FakeActor, harness } from "./harness/gjs.ts";
import { sectionView, textReading, valueReading } from "./harness/views.ts";

const MIB = 1024 ** 2;
const START = 1_700_000_000_000;
const HOVER_DELAY_MS = 320;

const readingsOf = (row: ReadingRow) => (row.actor as FakeActor).children;

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(START);
});

afterEach(() => {
	vi.useRealTimers();
});

describe("isDarkSurface", () => {
	it("treats a surface that has not painted yet as dark", () => {
		const actor = new FakeActor();
		actor.themeNodeThrows = true;
		expect(isDarkSurface(actor)).toBe(true);

		expect(isDarkSurface(new FakeActor())).toBe(true);
	});

	it("treats a nearly transparent background as dark", () => {
		const actor = new FakeActor();
		actor.themeColor = { red: 255, green: 255, blue: 255, alpha: 20 };
		expect(isDarkSurface(actor)).toBe(true);
	});

	it.each([
		{ name: "a white popup", red: 250, green: 250, blue: 250, dark: false },
		{ name: "the default dark shell", red: 20, green: 20, blue: 24, dark: true },
		{ name: "a mid grey either side of the line", red: 130, green: 130, blue: 130, dark: false },
		// Green carries most of the luminance and blue almost none, so the same
		// intensity reads light in one channel and dark in the other.
		{ name: "a bright green", red: 0, green: 230, blue: 0, dark: false },
		{ name: "a bright blue", red: 0, green: 0, blue: 230, dark: true },
	])("reads $name by its luminance", ({ red, green, blue, dark }) => {
		const actor = new FakeActor();
		actor.themeColor = { red, green, blue, alpha: 255 };
		expect(isDarkSurface(actor)).toBe(dark);
	});
});

describe("ReadingRow", () => {
	it("renders a text readout verbatim", () => {
		const row = new ReadingRow();
		row.update([textReading(" 42%")]);

		expect(readingsOf(row).map((cell) => cell.text)).toEqual([" 42%"]);
	});

	it("renders a live value through its quantizer", () => {
		const row = new ReadingRow();
		row.update([valueReading(2 * MIB)]);

		expect(readingsOf(row)[0]?.text).toBe("2.00 MiB");
	});

	it("pins each reading to its own fixed column", () => {
		const row = new ReadingRow();
		row.update([valueReading(MIB, W_BYTES), textReading("free", W_NATURAL)]);

		expect(readingsOf(row)[0]?.style).toBe(`min-width: ${W_BYTES}px;`);
		expect(readingsOf(row)[1]?.style).toBe("");
	});

	it("gives a glyph its own toned label ahead of the reading", () => {
		const row = new ReadingRow();
		const reading: Reading = { glyph: "↓", tone: "down", readout: asValue(MIB, DETAIL_RATE), width: W_RATE };
		row.update([reading]);

		const cells = readingsOf(row);
		expect(cells[0]?.text).toBe("↓");
		expect(cells[0]?.styleClasses.has("real-vitals-tone-down")).toBe(true);
		expect(cells[1]?.text).toBe("1.00 MiB/s");
	});

	it("updates in place while the shape of the row holds", () => {
		const row = new ReadingRow();
		row.update([valueReading(MIB)]);
		const cell = readingsOf(row)[0];

		vi.setSystemTime(START + 1_000);
		row.update([valueReading(8 * MIB)]);

		expect(readingsOf(row)[0]).toBe(cell);
		expect(cell?.text).toBe("8.00 MiB");
	});

	it("rebuilds when the formatting of a reading is swapped out", () => {
		const row = new ReadingRow();
		row.update([valueReading(MIB)]);
		const cell = readingsOf(row)[0];

		row.update([{ readout: asValue(MIB, DETAIL_RATE), width: W_BYTES }]);
		expect(readingsOf(row)[0]).not.toBe(cell);
		expect(readingsOf(row)[0]?.text).toBe("1.00 MiB/s");
	});

	it("carries its sticky state across in-place updates", () => {
		const row = new ReadingRow();
		row.update([valueReading(MIB)]);

		vi.setSystemTime(START + 100);
		row.update([valueReading(8 * MIB)]);
		expect(readingsOf(row)[0]?.text).toBe("1.00 MiB");

		vi.setSystemTime(START + 500);
		row.update([valueReading(8 * MIB)]);
		expect(readingsOf(row)[0]?.text).toBe("8.00 MiB");
	});

	it("skips the write when the rendered reading is unchanged", () => {
		const row = new ReadingRow();
		row.update([textReading("free")]);
		const writes = readingsOf(row)[0]?.textWrites;

		row.update([textReading("free")]);
		expect(readingsOf(row)[0]?.textWrites).toBe(writes);
	});
});

describe("StatGrid", () => {
	const rowsOf = (grid: StatGrid) => (grid.actor as FakeActor).children;

	it("lays out a label column beside its readings", () => {
		const grid = new StatGrid();
		grid.update([{ label: "Free", readings: [valueReading(MIB)] }]);

		const line = rowsOf(grid)[0];
		expect(line?.children[0]?.text).toBe("Free");
		expect(line?.children[0]?.style).toContain("min-width");
		expect(line?.children[1]?.children[0]?.text).toBe("1.00 MiB");
	});

	it("updates in place while the labels hold", () => {
		const grid = new StatGrid();
		grid.update([{ label: "Free", readings: [valueReading(MIB)] }]);
		const line = rowsOf(grid)[0];

		vi.setSystemTime(START + 1_000);
		grid.update([{ label: "Free", readings: [valueReading(4 * MIB)] }]);

		expect(rowsOf(grid)[0]).toBe(line);
		expect(line?.children[1]?.children[0]?.text).toBe("4.00 MiB");
	});

	it("rebuilds when the set of rows changes", () => {
		const grid = new StatGrid();
		grid.update([{ label: "Free", readings: [valueReading(MIB)] }]);
		const line = rowsOf(grid)[0];

		grid.update([
			{ label: "Free", readings: [valueReading(MIB)] },
			{ label: "Used", readings: [valueReading(MIB)] },
		]);

		expect(rowsOf(grid)).toHaveLength(2);
		expect(rowsOf(grid)[0]).not.toBe(line);
	});

	it("rebuilds when a row is renamed", () => {
		const grid = new StatGrid();
		grid.update([{ label: "wlan0", readings: [valueReading(MIB)] }]);
		grid.update([{ label: "Wi-Fi", readings: [valueReading(MIB)] }]);

		expect(rowsOf(grid)[0]?.children[0]?.text).toBe("Wi-Fi");
	});
});

describe("Tooltip", () => {
	it("waits for the pointer to rest before showing", () => {
		const tooltip = new Tooltip();
		tooltip.scheduleFor(new FakeActor(), () => sectionView());

		harness.clock.advance(HOVER_DELAY_MS - 1);
		expect(tooltip.visible).toBe(false);

		harness.clock.advance(1);
		expect(tooltip.visible).toBe(true);
	});

	it("tells its owner when it has appeared, so the display clock comes back up", () => {
		const shown = vi.fn();
		const tooltip = new Tooltip(shown);
		tooltip.scheduleFor(new FakeActor(), () => sectionView());
		harness.clock.advance(HOVER_DELAY_MS);

		expect(shown).toHaveBeenCalledTimes(1);
	});

	it("renders the section it was pointed at", () => {
		const tooltip = new Tooltip();
		tooltip.scheduleFor(new FakeActor(), () =>
			sectionView({ title: "Network", rows: [{ label: "wlan0", readings: [textReading("1.00 MiB/s")] }] }),
		);
		harness.clock.advance(HOVER_DELAY_MS);

		expect(harness.uiGroup.textsOf("real-vitals-tooltip-title")).toEqual(["Network"]);
		expect(harness.uiGroup.textsOf("real-vitals-grid-key")).toEqual(["wlan0"]);
	});

	it("drops a pending show when the pointer leaves first", () => {
		const tooltip = new Tooltip();
		tooltip.scheduleFor(new FakeActor(), () => sectionView());
		tooltip.hide();

		harness.clock.advance(HOVER_DELAY_MS * 2);
		expect(tooltip.visible).toBe(false);
		expect(harness.clock.sourceCount).toBe(0);
	});

	it("re-schedules onto the group the pointer moved to", () => {
		const tooltip = new Tooltip();
		tooltip.scheduleFor(new FakeActor(), () => sectionView({ title: "CPU" }));
		harness.clock.advance(HOVER_DELAY_MS / 2);
		tooltip.scheduleFor(new FakeActor(), () => sectionView({ title: "Memory" }));
		harness.clock.advance(HOVER_DELAY_MS);

		expect(harness.clock.sourceCount).toBe(0);
		expect(harness.uiGroup.textsOf("real-vitals-tooltip-title")).toEqual(["Memory"]);
	});

	it("re-renders from the live provider while shown, and not at all while hidden", () => {
		const provider = vi.fn(() => sectionView());
		const tooltip = new Tooltip();
		tooltip.refresh();
		expect(provider).not.toHaveBeenCalled();

		tooltip.scheduleFor(new FakeActor(), provider);
		harness.clock.advance(HOVER_DELAY_MS);
		tooltip.refresh();
		expect(provider).toHaveBeenCalledTimes(2);

		tooltip.hide();
		tooltip.refresh();
		expect(provider).toHaveBeenCalledTimes(2);
	});

	it("centres under its anchor", () => {
		const anchor = new FakeActor();
		anchor.position = [500, 30];
		anchor.transformedSize = [100, 20];

		const tooltip = new Tooltip();
		tooltip.scheduleFor(anchor, () => sectionView());
		harness.clock.advance(HOVER_DELAY_MS);

		const box = harness.uiGroup.children[0];
		expect(box?.position).toEqual([550, 54]);
	});

	it("keeps itself on screen at either edge", () => {
		const anchor = new FakeActor();
		anchor.transformedSize = [40, 20];

		const tooltip = new Tooltip();
		const box = harness.uiGroup.children[0];
		if (box) box.preferredWidth = 300;

		const showOver = (x: number) => {
			tooltip.hide();
			anchor.position = [x, 0];
			tooltip.scheduleFor(anchor, () => sectionView());
			harness.clock.advance(HOVER_DELAY_MS);
		};

		showOver(0);
		expect(box?.position[0]).toBe(4);

		showOver(harness.monitorWidth - 40);
		expect(box?.position[0]).toBe(harness.monitorWidth - 300 - 4);
	});
});
