import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RealVitalsIndicator } from "../src/indicator.ts";
import type { FakeActor, FakeMenu } from "./harness/gjs.ts";
import { harness } from "./harness/gjs.ts";
import { FakeVitalsProxy } from "./harness/proxy.ts";

const KIB = 1024;
const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const START = 1_700_000_000_000;

/** One display frame, long enough for a primed metric to reach the panel. */
const FRAME_MS = 62;

interface Mounted {
	indicator: RealVitalsIndicator;
	proxy: FakeVitalsProxy;
	button: FakeActor;
	menu: FakeMenu;
	/** Panel readings in layout order: memory, net down, net up, disk I/O, then volumes. */
	values: () => string[];
	percents: () => string[];
	tags: () => string[];
	paint: (frames?: number) => void;
}

function stageProxy(): FakeVitalsProxy {
	const proxy = new FakeVitalsProxy();
	proxy.CpuPercent = 42.4;
	proxy.MemUsedBytes = 8 * GIB;
	proxy.MemTotalBytes = 32 * GIB;
	proxy.NetLabels = { wlan0: "Wi-Fi" };
	proxy.DiskLabels = { "/": "root" };
	proxy.HistoryWindows = { cpu: 60, memory: 60, net_rx: 60, disk_throughput: 60, disk_capacity: 1800 };
	return proxy;
}

/** Builds the indicator and lets it connect to a staged daemon. */
async function mount(proxy: FakeVitalsProxy = stageProxy(), connect = true): Promise<Mounted> {
	const indicator = new RealVitalsIndicator();
	const attached = indicator.attach();
	const request = harness.proxyRequests[0];
	if (connect) {
		request?.callback(proxy.asProxy(), null);
	} else {
		request?.callback(null, new Error("no such name"));
	}
	await attached;

	const entry = harness.statusArea[0];
	if (!entry) throw new Error("the indicator never reached the panel");
	const button = entry.actor;
	const menu = (button as any).menu as FakeMenu;

	return {
		indicator,
		proxy,
		button,
		menu,
		values: () => button.textsOf("real-vitals-value"),
		percents: () => button.textsOf("real-vitals-percent"),
		tags: () => button.textsOf("real-vitals-tag"),
		paint: (frames = 1) => harness.clock.advance(FRAME_MS * frames),
	};
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(START);
});

afterEach(() => {
	vi.useRealTimers();
});

describe("panel placement", () => {
	it("sits at the end of the panel's left box", async () => {
		harness.leftBox.add_child(harness.leftBox);
		const { button } = await mount();

		expect(harness.statusArea[0]?.name).toBe("real-vitals");
		expect(harness.statusArea[0]?.position).toBe(harness.leftBox.get_n_children());
		expect(button.styleClasses.has("real-vitals-button")).toBe(true);
	});

	it("shows a placeholder for every reading until the daemon answers", async () => {
		const { values, percents } = await mount(stageProxy(), false);

		expect(percents()).toEqual(["    -"]);
		expect(values()).toEqual(["    -", "    -", "    -", "    -"]);
	});

	it("logs the failure rather than throwing when the daemon is absent", async () => {
		await mount(stageProxy(), false);

		expect(harness.errors[0]?.message).toContain("failed to connect");
	});
});

describe("initial state", () => {
	it("reads what the proxy has already cached", async () => {
		const { percents, values, paint } = await mount();
		paint();

		expect(percents()).toEqual([" 42%"]);
		// Memory reads as free space: 32 GiB total less 8 GiB used.
		expect(values()[0]).toBe("  24G");
	});

	it("brings up one group per volume, root first", async () => {
		const proxy = stageProxy();
		proxy.DiskCapacity = {
			"/home": [100 * GIB, 500 * GIB],
			"/": [50 * GIB, 200 * GIB],
		};
		proxy.DiskLabels = { "/": "root", "/home": "home" };
		const { tags, values, paint } = await mount(proxy);
		paint();

		expect(tags()).toEqual(["root", "home"]);
		expect(values().slice(-2)).toEqual(["  50G", " 100G"]);
	});

	it("sums the interfaces it was handed", async () => {
		const proxy = stageProxy();
		proxy.NetInterfaces = { wlan0: [2 * MIB, 512 * KIB], eth0: [MIB, 512 * KIB] };
		const { values, paint } = await mount(proxy);
		paint();

		expect(values()[1]).toBe(" 3.0M");
		expect(values()[2]).toBe(" 1.0M");
	});

	it("sums disk throughput across mounts", async () => {
		const proxy = stageProxy();
		proxy.DiskThroughput = { "/": 3 * MIB, "/home": MIB };
		const { values, paint } = await mount(proxy);
		paint();

		expect(values()[3]).toBe(" 4.0M");
	});
});

describe("live signals", () => {
	it("follows a fresh network sample", async () => {
		const { proxy, values, paint } = await mount();
		proxy.emitSignal("NetSampled", { wlan0: [4 * MIB, 0] });
		paint();

		expect(values()[1]).toBe(" 4.0M");
	});

	it("drops a removed interface from the total", async () => {
		const { proxy, values, paint } = await mount();
		proxy.emitSignal("NetSampled", { wlan0: [4 * MIB, 0], eth0: [4 * MIB, 0] });
		paint();
		expect(values()[1]).toBe(" 8.0M");

		proxy.emitSignal("NetInterfaceRemoved", "eth0");
		// The daemon sends the whole map every tick; a few fill the median window.
		for (let tick = 0; tick < 5; tick += 1) {
			proxy.emitSignal("NetSampled", { wlan0: [4 * MIB, 0] });
			paint(4);
		}
		paint(160);

		expect(values()[1]).toBe(" 4.0M");
	});

	it("adds a volume that appears while running", async () => {
		const { proxy, tags, paint } = await mount();
		expect(tags()).toEqual([]);

		proxy.emitSignal("DiskCapacityUpdated", "/mnt/backup", 10 * GIB, 40 * GIB);
		paint();

		expect(tags()).toEqual(["/mnt/backup"]);
	});

	it("takes a volume's name from the daemon's labels once they arrive", async () => {
		const { proxy, tags, paint } = await mount();
		proxy.emitSignal("DiskCapacityUpdated", "/mnt/backup", 10 * GIB, 40 * GIB);
		paint();

		proxy.DiskLabels = { "/mnt/backup": "backup" };
		proxy.notify("g-properties-changed");

		expect(tags()).toEqual(["backup"]);
	});

	it("tears down a volume that goes away", async () => {
		const { proxy, tags, values, paint } = await mount();
		proxy.emitSignal("DiskCapacityUpdated", "/mnt/backup", 10 * GIB, 40 * GIB);
		paint();
		expect(values()).toHaveLength(5);

		proxy.emitSignal("DiskMountRemoved", "/mnt/backup");
		expect(tags()).toEqual([]);
		expect(values()).toHaveLength(4);
	});

	it("applies only the properties a change actually carried", async () => {
		const { proxy, percents, values, paint } = await mount();
		paint();
		const memory = values()[0];

		proxy.CpuPercent = 91;
		proxy.MemUsedBytes = null;
		proxy.MemTotalBytes = null;
		for (let tick = 0; tick < 7; tick += 1) {
			proxy.notify("g-properties-changed");
			paint(4);
		}
		paint(160);

		expect(percents()).toEqual([" 91%"]);
		expect(values()[0]).toBe(memory);
	});

	it("falls back to placeholders when the daemon goes away", async () => {
		const { proxy, percents, values, paint } = await mount();
		paint();
		expect(percents()).toEqual([" 42%"]);

		proxy.g_name_owner = null;
		proxy.notify("notify::g-name-owner");

		expect(percents()).toEqual(["    -"]);
		expect(values()).toEqual(["    -", "    -", "    -", "    -"]);
	});
});

describe("the display clock", () => {
	it("idles down once every reading has arrived, and wakes on a sample", async () => {
		const { proxy, paint } = await mount();
		paint(60);
		expect(harness.clock.intervals).toEqual([1000]);

		proxy.emitSignal("NetSampled", { wlan0: [8 * MIB, 0] });
		expect(harness.clock.intervals).toEqual([FRAME_MS]);
	});

	it("stops painting once it has been destroyed", async () => {
		const { indicator, proxy, button } = await mount();
		indicator.destroy();

		expect(harness.clock.sourceCount).toBe(0);
		expect(proxy.connectionCount).toBe(0);
		expect(button.destroyed).toBe(true);
	});
});

describe("the dropdown", () => {
	it("opens on the overview, one row per section", async () => {
		const proxy = stageProxy();
		proxy.DiskCapacity = { "/": [50 * GIB, 200 * GIB] };
		const { menu, paint } = await mount(proxy);
		paint();
		menu.open();

		expect(menu.chipBox?.children.map((chip) => chip.text)).toEqual([
			"Overview",
			"CPU",
			"Memory",
			"Network",
			"Disk I/O",
			"root",
		]);
	});

	it("names each interface in the network breakdown", async () => {
		const { proxy, menu, paint } = await mount();
		proxy.emitSignal("NetSampled", { wlan0: [4 * MIB, MIB], eth0: [0, 0] });
		paint();
		menu.open();

		menu.chipBox?.children[3]?.emit("clicked");
		harness.clock.advance(0);

		expect(menu.body?.textsOf("real-vitals-grid-key")).toEqual(["Wi-Fi", "eth0", "Total"]);
	});

	it("breaks a volume down into free, used and total", async () => {
		const proxy = stageProxy();
		proxy.DiskCapacity = { "/": [50 * GIB, 200 * GIB] };
		const { menu, paint } = await mount(proxy);
		paint();
		menu.open();

		menu.chipBox?.children[5]?.emit("clicked");
		harness.clock.advance(0);

		const body = menu.body;
		expect(body?.textsOf("real-vitals-grid-key")).toEqual(["Free", "Used", "Total", "I/O", "Mounted at"]);
		expect(body?.textsOf("real-vitals-reading")).toContain("50.0 GiB");
		expect(body?.textsOf("real-vitals-reading")).toContain("200 GiB");
	});

	it("keeps the open menu current as samples land", async () => {
		const { proxy, menu, paint } = await mount();
		menu.open();
		menu.chipBox?.children[4]?.emit("clicked");
		harness.clock.advance(0);

		for (let tick = 0; tick < 5; tick += 1) {
			proxy.emitSignal("DiskThroughputSampled", { "/": 6 * MIB });
			paint(4);
		}
		paint(160);

		expect(menu.body?.textsOf("real-vitals-reading")).toContain("6.00 MiB/s");
	});

	it("seeds a graph from the daemon's history the first time it is drawn", async () => {
		const { proxy, menu, paint } = await mount();
		paint();
		menu.open();

		await vi.waitFor(() => expect(proxy.historyCalls.length).toBeGreaterThan(0));
		expect(proxy.historyCalls).toContainEqual({ category: "cpu", key: "total" });
	});
});
