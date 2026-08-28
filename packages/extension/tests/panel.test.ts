import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PanelGroup, TextLabel, ValueLabel } from "../src/panel.ts";
import { PANEL_BYTES, PANEL_PERCENT } from "../src/quantize.ts";
import { Tooltip } from "../src/widgets.ts";
import { type FakeActor, harness } from "./harness/gjs.ts";
import { sectionView } from "./harness/views.ts";

const MIB = 1024 ** 2;
const START = 1_700_000_000_000;

const actorOf = (owner: { actor: any }): FakeActor => owner.actor as FakeActor;

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(START);
});

afterEach(() => {
	vi.useRealTimers();
});

describe("TextLabel", () => {
	it("reports what is on screen right now", () => {
		const label = new TextLabel("real-vitals-tag", "nvme");
		expect(label.text).toBe("nvme");
	});

	it("skips the write when the rendered text is unchanged", () => {
		const label = new TextLabel("real-vitals-value");
		label.set("1.0G");
		const writes = actorOf(label).textWrites;

		label.set("1.0G");
		expect(actorOf(label).textWrites).toBe(writes);

		label.set("1.1G");
		expect(actorOf(label).textWrites).toBe(writes + 1);
	});
});

describe("ValueLabel", () => {
	it("renders through its quantizer", () => {
		const label = new ValueLabel("real-vitals-percent", PANEL_PERCENT);
		label.setValue(42.4);

		expect(label.text).toBe(" 42%");
	});

	it("takes literal text for a placeholder", () => {
		const label = new ValueLabel("real-vitals-value", PANEL_BYTES);
		label.set("    -");

		expect(label.text).toBe("    -");
	});

	it("holds a reading for the shared dwell before moving on", () => {
		const label = new ValueLabel("real-vitals-value", PANEL_BYTES);
		label.setValue(MIB);
		expect(label.text).toBe(" 1.0M");

		vi.setSystemTime(START + 100);
		label.setValue(8 * MIB);
		expect(label.text).toBe(" 1.0M");

		vi.setSystemTime(START + 400);
		label.setValue(8 * MIB);
		expect(label.text).toBe(" 8.0M");
	});
});

describe("PanelGroup", () => {
	it("leads with its icon", () => {
		const group = new PanelGroup("cpu", "cpu-symbolic");

		expect(group.sectionId).toBe("cpu");
		expect(group.actor.children).toHaveLength(1);
		expect(group.actor.children[0].gicon).toEqual({ path: "/extensions/real-vitals/icons/cpu-symbolic.svg" });
	});

	it("puts a direction arrow ahead of each rate reading", () => {
		const group = new PanelGroup("network", "network-symbolic");
		group.addRate("down");
		group.addRate("up");

		const classes = group.actor.children.map((child: FakeActor) => [...child.styleClasses].join(" "));
		expect(classes).toEqual([
			"real-vitals-icon",
			"real-vitals-arrow-down",
			"real-vitals-value",
			"real-vitals-arrow-up",
			"real-vitals-value",
		]);
		expect(group.actor.children[1].text).toBe("↓");
		expect(group.actor.children[3].text).toBe("↑");
	});

	it("appends a tag, a reading and a bar in the order they were added", () => {
		const group = new PanelGroup("disk:/", "disk-symbolic");
		const tag = group.addTag("root");
		group.addValue();
		group.addBar();

		expect(tag.text).toBe("root");
		expect(group.actor.children).toHaveLength(4);
	});

	it.each([
		{ name: "just left of the group", x: 99, inside: false },
		{ name: "its leading edge", x: 100, inside: true },
		{ name: "the middle", x: 120, inside: true },
		{ name: "its last pixel", x: 139, inside: true },
		{ name: "the first pixel of the next group", x: 140, inside: false },
	])("hit-tests $name against its allocation", ({ x, inside }) => {
		const group = new PanelGroup("cpu", "cpu-symbolic");
		group.actor.position = [100, 0];
		group.actor.transformedSize = [40, 20];

		expect(group.containsX(x)).toBe(inside);
	});

	it("shows the tooltip once the pointer has rested, and hides it on leave", () => {
		const tooltip = new Tooltip();
		const group = new PanelGroup("cpu", "cpu-symbolic");
		group.attachTooltip(tooltip, () => sectionView());

		group.actor.hover = true;
		group.actor.emit("notify::hover");
		expect(tooltip.visible).toBe(false);

		harness.clock.advance(320);
		expect(tooltip.visible).toBe(true);

		group.actor.hover = false;
		group.actor.emit("notify::hover");
		expect(tooltip.visible).toBe(false);
	});

	it("disconnects and tears down its actor on destroy", () => {
		const tooltip = new Tooltip();
		const group = new PanelGroup("cpu", "cpu-symbolic");
		group.attachTooltip(tooltip, () => sectionView());
		group.destroy();

		expect(group.actor.handlerCount).toBe(0);
		expect(group.actor.destroyed).toBe(true);
	});
});
