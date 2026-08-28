import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HistorySample } from "../src/dbus.ts";
import { VitalsMenu } from "../src/menu.ts";
import { SeriesStore } from "../src/series.ts";
import { FakeActor, harness } from "./harness/gjs.ts";
import { sectionView, textReading } from "./harness/views.ts";

const START = 1_700_000_000_000;

/** The parts of a PopupMenu that the dropdown actually reaches for. */
function makeMenu() {
	const items: FakeActor[] = [];
	return {
		actor: new FakeActor(),
		box: new FakeActor(),
		items,
		addMenuItem: (item: FakeActor) => items.push(item),
	};
}

function mount(fetchHistory: (category: string, key: string) => Promise<HistorySample[]> = () => Promise.resolve([])) {
	const menu = makeMenu();
	const store = new SeriesStore(fetchHistory);
	const view = new VitalsMenu(menu, store);
	const chipBox = () => menu.items[0]?.children[0] as FakeActor;
	const body = () => menu.items[1]?.children[0] as FakeActor;
	return { menu, store, view, chipBox, body };
}

const CPU = sectionView();
const NETWORK = sectionView({
	id: "network",
	title: "Network",
	icon: "network-symbolic",
	rows: [{ label: "wlan0", readings: [textReading("1.00 MiB/s")] }],
	series: [
		{ id: "net.rx", label: "↓ Download", tone: "down", side: "top" },
		{ id: "net.tx", label: "↑ Upload", tone: "up", side: "bottom" },
	],
});

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(START);
});

afterEach(() => {
	vi.useRealTimers();
});

describe("VitalsMenu", () => {
	it("offers a chip for the overview and one per section", () => {
		const { view, chipBox } = mount();
		view.present([CPU, NETWORK], null);

		expect(chipBox().children.map((chip) => chip.text)).toEqual(["Overview", "CPU", "Network"]);
	});

	it("opens on the overview when the pointer was over no section", () => {
		const { view, body, chipBox } = mount();
		view.present([CPU, NETWORK], null);

		expect(body().children).toHaveLength(2);
		expect(chipBox().children[0]?.styleClasses.has("real-vitals-chip-active")).toBe(true);
	});

	it("opens on the section the pointer was over", () => {
		const { view, body, chipBox } = mount();
		view.present([CPU, NETWORK], "network");

		expect(body().textsOf("real-vitals-detail-title")).toEqual(["Network"]);
		expect(chipBox().children[2]?.styleClasses.has("real-vitals-chip-active")).toBe(true);
	});

	it("falls back to the overview for a section it does not have", () => {
		const { view, body } = mount();
		view.present([CPU], "disk:/mnt/gone");

		expect(body().textsOf("real-vitals-detail-title")).toEqual([]);
		expect(body().children).toHaveLength(1);
	});

	it("keys a graph carrying more than one line", () => {
		const { view, body } = mount();
		view.present([CPU, NETWORK], "network");
		expect(body().textsOf("real-vitals-legend-key")).toEqual(["↓ Download", "↑ Upload"]);

		view.present([CPU, NETWORK], "cpu");
		expect(body().textsOf("real-vitals-legend-key")).toEqual([]);
	});

	it("keeps its chips while the same sections are present", () => {
		const { view, chipBox } = mount();
		view.present([CPU, NETWORK], null);
		const chips = chipBox().children;

		view.present([CPU, NETWORK], null);
		expect(chipBox().children).toEqual(chips);
	});

	it("rebuilds its chips when a volume comes or goes", () => {
		const { view, chipBox } = mount();
		view.present([CPU], null);
		view.present([CPU, sectionView({ id: "disk:/mnt", title: "backup" })], null);

		expect(chipBox().children.map((chip) => chip.text)).toEqual(["Overview", "CPU", "backup"]);
	});

	it("defers a chip's own click until the emission that caused it has finished", () => {
		const { view, chipBox, body } = mount();
		view.present([CPU, NETWORK], null);

		chipBox().children[2]?.emit("clicked");
		expect(body().textsOf("real-vitals-detail-title")).toEqual([]);

		harness.clock.advance(0);
		expect(body().textsOf("real-vitals-detail-title")).toEqual(["Network"]);
	});

	it("takes the last click when two arrive before the switch", () => {
		const { view, chipBox, body } = mount();
		view.present([CPU, NETWORK], null);

		chipBox().children[2]?.emit("clicked");
		chipBox().children[1]?.emit("clicked");
		harness.clock.advance(0);

		expect(body().textsOf("real-vitals-detail-title")).toEqual(["CPU"]);
		expect(harness.clock.sourceCount).toBe(0);
	});

	it("opens a section from its overview row", () => {
		const { view, body } = mount();
		view.present([CPU, NETWORK], null);

		body().children[1]?.emit("clicked");
		harness.clock.advance(0);

		expect(body().textsOf("real-vitals-detail-title")).toEqual(["Network"]);
	});

	it("updates overview readings in place", () => {
		const { view, body } = mount();
		view.present([CPU, NETWORK], null);
		const rows = body().children;

		view.refresh([sectionView({ summary: [textReading(" 91%")] }), NETWORK]);

		expect(body().children).toEqual(rows);
		expect(body().textsOf("real-vitals-reading")).toContain(" 91%");
	});

	it("updates the open section's readings in place", () => {
		const { view, body } = mount();
		view.present([CPU, NETWORK], "network");
		const children = body().children;

		view.refresh([CPU, sectionView({ ...NETWORK, rows: [{ label: "wlan0", readings: [textReading("4.00 MiB/s")] }] })]);

		expect(body().children).toEqual(children);
		expect(body().textsOf("real-vitals-reading")).toContain("4.00 MiB/s");
	});

	it("ignores a refresh for a section that has since gone", () => {
		const { view, body } = mount();
		view.present([CPU, NETWORK], "network");

		expect(() => view.refresh([CPU])).not.toThrow();
		expect(body().textsOf("real-vitals-detail-title")).toEqual(["Network"]);
	});

	it("seeds a graph from daemon history the first time it is drawn", async () => {
		const fetchHistory = vi.fn(() => Promise.resolve<HistorySample[]>([[START - 1_000, 5]]));
		const { view } = mount(fetchHistory);

		view.present(
			[
				sectionView({
					series: [{ id: "cpu", label: "Busy", tone: "neutral", seed: { category: "cpu", key: "total" } }],
				}),
			],
			null,
		);
		view.refresh([
			sectionView({ series: [{ id: "cpu", label: "Busy", tone: "neutral", seed: { category: "cpu", key: "total" } }] }),
		]);

		await vi.waitFor(() => expect(fetchHistory).toHaveBeenCalledTimes(1));
		expect(fetchHistory).toHaveBeenCalledWith("cpu", "total");
	});

	it("follows the shell's theme onto the popup", () => {
		const { view, menu } = mount();
		menu.box.themeColor = { red: 250, green: 250, blue: 250, alpha: 255 };
		view.present([CPU], null);

		expect(menu.actor.styleClasses.has("real-vitals-light")).toBe(true);
		expect(menu.actor.styleClasses.has("real-vitals-dark")).toBe(false);
	});

	it("drops a pending switch when the menu goes away", () => {
		const { view, chipBox } = mount();
		view.present([CPU, NETWORK], null);
		chipBox().children[2]?.emit("clicked");

		view.destroy();
		expect(harness.clock.sourceCount).toBe(0);
	});
});
