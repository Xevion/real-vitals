import {
	connectVitalsProxy,
	type DiskCapacityStats,
	getHistory,
	type NetStats,
	snapshot,
	type VitalsProxy,
	type VitalsSnapshot,
} from "./dbus.ts";
import { formatBytes, formatBytesLong, formatPercent, formatRate } from "./format.ts";
import { VitalsMenu } from "./menu.ts";
import {
	type Reading,
	type SectionView,
	type StatRow,
	W_BYTES,
	W_NATURAL,
	W_NOTE,
	W_PERCENT,
	W_RATE,
} from "./model.ts";
import { PanelGroup, type ValueLabel } from "./panel.ts";
import { SeriesStore } from "./series.ts";
import { Smoother } from "./smoothing.ts";
import { Tooltip } from "./widgets.ts";

const { St, GLib } = imports.gi;
const Main = imports.ui.main;
const PanelMenu = imports.ui.panelMenu;

/** Rates are normalised against a rolling ceiling; this is its floor, so idle links read as empty. */
const RATE_CEILING_FLOOR = 1024 * 1024;
const RATE_CEILING_DECAY = 0.995;

/** Readings redraw at most this often, however fast the daemon pushes. */
const VIEW_REFRESH_US = 200_000;

/** Fallback plot windows, used only until the daemon reports its own retention. */
const FAST_WINDOW_SECS = 60;
const CAPACITY_WINDOW_SECS = 1800;

const NO_VALUE = "    -";

/** Section id namespace for per-mount capacity, keyed by mount point. */
const DISK_PREFIX = "disk:";

function diskId(mount: string): string {
	return `${DISK_PREFIX}${mount}`;
}

const CPU_SMOOTHING = { window: 15, alpha: 0.35, deadband: 0.75 };
const MEMORY_SMOOTHING = { window: 5, alpha: 0.5, deadband: 32 * 1024 ** 2 };
const RATE_SMOOTHING = { window: 5, alpha: 0.45, deadband: 0 };

interface DiskPanelEntry {
	group: PanelGroup;
	tag: ValueLabel;
	value: ValueLabel;
	bar: any;
}

class RateScale {
	private ceiling = RATE_CEILING_FLOOR;

	fractionOf(bps: number): number {
		this.ceiling = Math.max(RATE_CEILING_FLOOR, this.ceiling * RATE_CEILING_DECAY, bps);
		return bps / this.ceiling;
	}
}

function sortMounts(mounts: string[]): string[] {
	return [...mounts].sort((a, b) => {
		if (a === "/") return -1;
		if (b === "/") return 1;
		return a.localeCompare(b);
	});
}

function bytes(value: number): Reading {
	return { value: formatBytesLong(value), width: W_BYTES };
}

function rate(value: number, glyph?: string, tone?: "down" | "up"): Reading {
	return { glyph, tone, value: formatRate(value), width: W_RATE };
}

function note(text: string): Reading {
	return { value: text, width: W_NOTE };
}

function percentOf(part: number, whole: number): string {
	return whole > 0 ? `${Math.round((part / whole) * 100)}%` : "—";
}

class RealVitalsIndicator {
	private readonly button: any;
	private readonly panelBox: any;
	private readonly tooltip = new Tooltip();
	private readonly store: SeriesStore;
	private readonly menu: VitalsMenu;

	private readonly cpuGroup = new PanelGroup("cpu", "cpu-symbolic");
	private readonly cpuValue: ValueLabel;
	private readonly cpuBar: any;
	private readonly cpuSmoother = new Smoother(CPU_SMOOTHING);
	private cpuRaw = 0;

	private readonly memGroup = new PanelGroup("memory", "memory-symbolic");
	private readonly memValue: ValueLabel;
	private readonly memBar: any;
	private readonly memSmoother = new Smoother(MEMORY_SMOOTHING);
	private memUsed = 0;
	private memTotal = 0;

	private readonly netGroup = new PanelGroup("network", "network-symbolic");
	private readonly netRxValue: ValueLabel;
	private readonly netTxValue: ValueLabel;
	private readonly netBar: any;
	private readonly netRxSmoother = new Smoother(RATE_SMOOTHING);
	private readonly netTxSmoother = new Smoother(RATE_SMOOTHING);
	private readonly netScale = new RateScale();
	private readonly netStats = new Map<string, NetStats>();

	private readonly ioGroup = new PanelGroup("disk-io", "disk-io-symbolic");
	private readonly ioValue: ValueLabel;
	private readonly ioBar: any;
	private readonly ioSmoother = new Smoother(RATE_SMOOTHING);
	private readonly ioScale = new RateScale();
	private readonly diskIo = new Map<string, number>();

	private readonly diskEntries = new Map<string, DiskPanelEntry>();
	private readonly diskCapacity = new Map<string, DiskCapacityStats>();
	private readonly dbusSignalIds: number[] = [];
	private readonly gobjectSignalIds: number[] = [];
	private proxy: VitalsProxy | null = null;
	private diskLabels: Record<string, string> = {};
	private netLabels: Record<string, string> = {};
	private historyWindows: Record<string, number> = {};
	private lastViewRefresh = 0;

	constructor() {
		this.button = new PanelMenu.Button(0.0, "real-vitals", false);
		this.button.add_style_class_name("real-vitals-button");

		this.cpuValue = this.cpuGroup.addPercent();
		this.cpuBar = this.cpuGroup.addBar();

		this.memValue = this.memGroup.addValue();
		this.memBar = this.memGroup.addBar();

		this.netRxValue = this.netGroup.addRate("down");
		this.netTxValue = this.netGroup.addRate("up");
		this.netBar = this.netGroup.addBar();

		this.ioValue = this.ioGroup.addValue();
		this.ioBar = this.ioGroup.addBar();

		this.panelBox = new St.BoxLayout({ vertical: false, style_class: "real-vitals-panel" });
		for (const group of this.fixedGroups()) {
			group.attachTooltip(this.tooltip, () => this.viewFor(group.sectionId));
			this.panelBox.add_child(group.actor);
		}
		this.button.add_child(this.panelBox);
		this.setOffline();

		this.store = new SeriesStore((category, key) =>
			this.proxy ? getHistory(this.proxy, category, key) : Promise.resolve([]),
		);
		this.menu = new VitalsMenu(this.button.menu, this.store);
		this.button.menu.connect("open-state-changed", (_menu: unknown, open: boolean) => {
			if (!open) return;
			this.tooltip.hide();
			this.menu.present(this.buildViews(), this.sectionUnderPointer());
		});

		// Vitals lived at the end of the left box; match it rather than crowding
		// the system indicators on the right.
		const leftBox = Main.panel._leftBox;
		const position = leftBox ? leftBox.get_n_children() : 1;
		Main.panel.addToStatusArea("real-vitals", this.button, position, "left");
	}

	async attach(): Promise<void> {
		try {
			this.proxy = await connectVitalsProxy();
		} catch (error) {
			this.setOffline();
			logError(error, "real-vitals: failed to connect to real-vitalsd");
			return;
		}

		this.applySnapshot(snapshot(this.proxy), true);
		this.wireSignals(this.proxy);
	}

	private fixedGroups(): PanelGroup[] {
		return [this.cpuGroup, this.memGroup, this.netGroup, this.ioGroup];
	}

	private setOffline(): void {
		this.cpuValue.set(NO_VALUE);
		this.memValue.set(NO_VALUE);
		this.netRxValue.set(NO_VALUE);
		this.netTxValue.set(NO_VALUE);
		this.ioValue.set(NO_VALUE);
		for (const entry of this.diskEntries.values()) {
			entry.value.set(NO_VALUE);
		}
	}

	/** Applies whichever fields the snapshot actually carries, leaving nulls alone. */
	private applySnapshot(state: VitalsSnapshot, initial: boolean): void {
		if (state.diskLabels) this.applyDiskLabels(state.diskLabels);
		if (state.netLabels) this.netLabels = state.netLabels;
		if (state.historyWindows) this.historyWindows = state.historyWindows;
		if (state.cpuPercent !== null) this.updateCpu(state.cpuPercent);
		if (state.memUsedBytes !== null && state.memTotalBytes !== null) {
			this.updateMemory(state.memUsedBytes, state.memTotalBytes);
		}

		if (initial) this.applyInitialCollections(state);
	}

	/** Per-key collections arrive as signals afterwards; these seed the first render. */
	private applyInitialCollections(state: VitalsSnapshot): void {
		if (state.netInterfaces) {
			for (const [iface, stats] of Object.entries(state.netInterfaces)) {
				this.netStats.set(iface, stats);
			}
			this.updateNet();
		}
		if (state.diskThroughput) {
			for (const [mount, bps] of Object.entries(state.diskThroughput)) {
				this.diskIo.set(mount, bps);
			}
			this.updateDiskIo();
		}
		if (!state.diskCapacity) return;
		for (const mount of sortMounts(Object.keys(state.diskCapacity))) {
			const stats = state.diskCapacity[mount];
			if (stats) this.updateDiskCapacity(mount, stats);
		}
	}

	private wireSignals(proxy: VitalsProxy): void {
		this.gobjectSignalIds.push(
			proxy.connect("notify::g-name-owner", (p) => {
				if (!p.g_name_owner) this.setOffline();
			}),
		);
		this.gobjectSignalIds.push(proxy.connect("g-properties-changed", (p) => this.applySnapshot(snapshot(p), false)));

		this.dbusSignalIds.push(
			proxy.connectSignal("NetChanged", (_p, _sender, args: any[]) => {
				const [iface, rxBps, txBps] = args as [string, number, number];
				this.netStats.set(iface, [rxBps, txBps]);
				this.updateNet();
			}),
		);
		this.dbusSignalIds.push(
			proxy.connectSignal("NetInterfaceRemoved", (_p, _sender, args: any[]) => {
				const [iface] = args as [string];
				this.netStats.delete(iface);
				this.updateNet();
			}),
		);
		this.dbusSignalIds.push(
			proxy.connectSignal("DiskThroughputUpdated", (_p, _sender, args: any[]) => {
				const [mount, ioBps] = args as [string, number];
				this.diskIo.set(mount, ioBps);
				this.updateDiskIo();
			}),
		);
		this.dbusSignalIds.push(
			proxy.connectSignal("DiskCapacityUpdated", (_p, _sender, args: any[]) => {
				const [mount, freeBytes, totalBytes] = args as [string, number, number];
				this.updateDiskCapacity(mount, [freeBytes, totalBytes]);
			}),
		);
		this.dbusSignalIds.push(
			proxy.connectSignal("DiskMountRemoved", (_p, _sender, args: any[]) => {
				const [mount] = args as [string];
				this.diskIo.delete(mount);
				this.diskCapacity.delete(mount);
				this.store.drop(diskId(mount));
				this.updateDiskIo();
				this.removeDiskEntry(mount);
			}),
		);
	}

	private updateCpu(percent: number): void {
		this.cpuRaw = percent;
		this.cpuSmoother.push(percent);
		this.cpuValue.set(formatPercent(this.cpuSmoother.display));
		this.cpuBar.setFraction(percent / 100);
		this.store.push("cpu", this.windowFor("cpu", FAST_WINDOW_SECS), percent);
		this.refreshLiveViews();
	}

	private updateMemory(used: number, total: number): void {
		if (total <= 0) return;
		this.memUsed = used;
		this.memTotal = total;
		this.memSmoother.push(used);
		this.memValue.set(formatBytes(total - this.memSmoother.display));
		this.memBar.setFraction(used / total);
		this.store.push("memory", this.windowFor("memory", FAST_WINDOW_SECS), used);
		this.refreshLiveViews();
	}

	private updateNet(): void {
		const [rx, tx] = this.netTotals();
		this.netRxSmoother.push(rx);
		this.netTxSmoother.push(tx);
		this.netRxValue.set(formatBytes(this.netRxSmoother.display));
		this.netTxValue.set(formatBytes(this.netTxSmoother.display));
		this.netBar.setFraction(this.netScale.fractionOf(rx + tx));
		const window = this.windowFor("net_rx", FAST_WINDOW_SECS);
		this.store.push("net.rx", window, rx);
		this.store.push("net.tx", window, tx);
		this.refreshLiveViews();
	}

	private updateDiskIo(): void {
		const total = this.diskIoTotal();
		this.ioSmoother.push(total);
		this.ioValue.set(formatBytes(this.ioSmoother.display));
		this.ioBar.setFraction(this.ioScale.fractionOf(total));
		this.store.push("io", this.windowFor("disk_throughput", FAST_WINDOW_SECS), total);
		this.refreshLiveViews();
	}

	private updateDiskCapacity(mount: string, [free, total]: DiskCapacityStats): void {
		this.diskCapacity.set(mount, [free, total]);
		this.store.push(diskId(mount), this.windowFor("disk_capacity", CAPACITY_WINDOW_SECS), free);

		let entry = this.diskEntries.get(mount);
		if (!entry) {
			const group = new PanelGroup(diskId(mount), "disk-symbolic");
			const tag = group.addTag(this.diskName(mount));
			const value = group.addValue();
			const bar = group.addBar();
			group.attachTooltip(this.tooltip, () => this.viewFor(group.sectionId));
			this.panelBox.add_child(group.actor);
			entry = { group, tag, value, bar };
			this.diskEntries.set(mount, entry);
		}

		entry.value.set(formatBytes(free));
		entry.bar.setFraction((total - free) / total);
		this.refreshLiveViews();
	}

	private applyDiskLabels(labels: Record<string, string>): void {
		this.diskLabels = labels;
		for (const [mount, entry] of this.diskEntries) {
			entry.tag.set(this.diskName(mount));
		}
	}

	private removeDiskEntry(mount: string): void {
		const entry = this.diskEntries.get(mount);
		if (!entry) return;
		entry.group.destroy();
		this.diskEntries.delete(mount);
	}

	private diskName(mount: string): string {
		return this.diskLabels[mount] ?? mount;
	}

	private netName(iface: string): string {
		return this.netLabels[iface] ?? iface;
	}

	/** Plot window for a daemon history category, falling back until it reports one. */
	private windowFor(category: string, fallback: number): number {
		return this.historyWindows[category] ?? fallback;
	}

	private netTotals(): [number, number] {
		let rx = 0;
		let tx = 0;
		for (const [ifaceRx, ifaceTx] of this.netStats.values()) {
			rx += ifaceRx;
			tx += ifaceTx;
		}
		return [rx, tx];
	}

	private diskIoTotal(): number {
		let total = 0;
		for (const bps of this.diskIo.values()) {
			total += bps;
		}
		return total;
	}

	private refreshLiveViews(): void {
		if (!this.tooltip.visible && !this.button.menu.isOpen) return;

		const now = GLib.get_monotonic_time();
		if (now - this.lastViewRefresh < VIEW_REFRESH_US) return;
		this.lastViewRefresh = now;

		this.tooltip.refresh();
		if (this.button.menu.isOpen) this.menu.refresh(this.buildViews());
	}

	private sectionUnderPointer(): string | null {
		const [pointerX] = global.get_pointer();
		const groups = [...this.fixedGroups(), ...[...this.diskEntries.values()].map((entry) => entry.group)];
		return groups.find((group) => group.containsX(pointerX))?.sectionId ?? null;
	}

	private sectionIds(): string[] {
		return ["cpu", "memory", "network", "disk-io", ...sortMounts([...this.diskCapacity.keys()]).map(diskId)];
	}

	private buildViews(): SectionView[] {
		return this.sectionIds().map((id) => this.viewFor(id));
	}

	/** Builds one section. The tooltip needs a single one, not the whole sweep. */
	private viewFor(id: string): SectionView {
		if (id === "cpu") return this.cpuView();
		if (id === "memory") return this.memoryView();
		if (id === "network") return this.networkView();
		if (id === "disk-io") return this.diskIoView();
		if (id.startsWith(DISK_PREFIX)) return this.diskView(id.slice(DISK_PREFIX.length));
		return {
			id,
			title: id,
			icon: "cpu-symbolic",
			summary: [],
			fraction: null,
			rows: [],
			series: [],
			windowSecs: FAST_WINDOW_SECS,
			zeroBased: true,
		};
	}

	private cpuView(): SectionView {
		return {
			id: "cpu",
			title: "CPU",
			icon: "cpu-symbolic",
			summary: [{ value: formatPercent(this.cpuSmoother.display), width: W_PERCENT }],
			fraction: this.cpuRaw / 100,
			rows: [
				{ label: "Sustained", readings: [{ value: `${this.cpuSmoother.display.toFixed(1)}%`, width: W_PERCENT }] },
				{ label: "Right now", readings: [{ value: `${this.cpuRaw.toFixed(1)}%`, width: W_PERCENT }] },
				{ label: "Idle", readings: [{ value: `${Math.max(0, 100 - this.cpuRaw).toFixed(1)}%`, width: W_PERCENT }] },
			],
			series: [{ id: "cpu", label: "Busy", tone: "neutral", seed: { category: "cpu", key: "total" } }],
			windowSecs: this.windowFor("cpu", FAST_WINDOW_SECS),
			zeroBased: true,
		};
	}

	private memoryView(): SectionView {
		const free = Math.max(0, this.memTotal - this.memUsed);
		return {
			id: "memory",
			title: "Memory",
			icon: "memory-symbolic",
			summary: [bytes(free), note("free")],
			fraction: this.memTotal > 0 ? this.memUsed / this.memTotal : null,
			rows: [
				{ label: "Free", readings: [bytes(free), note(percentOf(free, this.memTotal))] },
				{ label: "Used", readings: [bytes(this.memUsed), note(percentOf(this.memUsed, this.memTotal))] },
				{ label: "Total", readings: [bytes(this.memTotal), note("")] },
			],
			series: [{ id: "memory", label: "Used", tone: "neutral", seed: { category: "memory", key: "used" } }],
			windowSecs: this.windowFor("memory", FAST_WINDOW_SECS),
			zeroBased: false,
		};
	}

	private networkView(): SectionView {
		const [rx, tx] = this.netTotals();
		const rows: StatRow[] = [];
		for (const [iface, [ifaceRx, ifaceTx]] of this.netStats) {
			rows.push({
				label: this.netName(iface),
				readings: [rate(ifaceRx, "↓", "down"), rate(ifaceTx, "↑", "up")],
			});
		}
		rows.push({ label: "Total", readings: [rate(rx, "↓", "down"), rate(tx, "↑", "up")] });

		return {
			id: "network",
			title: "Network",
			icon: "network-symbolic",
			summary: [rate(rx, "↓", "down"), rate(tx, "↑", "up")],
			fraction: null,
			rows,
			series: [
				{ id: "net.rx", label: "↓ Download", tone: "down" },
				{ id: "net.tx", label: "↑ Upload", tone: "up" },
			],
			windowSecs: this.windowFor("net_rx", FAST_WINDOW_SECS),
			zeroBased: true,
		};
	}

	private diskIoView(): SectionView {
		const rows: StatRow[] = [];
		for (const [mount, bps] of this.diskIo) {
			rows.push({ label: this.diskName(mount), readings: [rate(bps)] });
		}
		rows.push({ label: "Total", readings: [rate(this.diskIoTotal())] });

		return {
			id: "disk-io",
			title: "Disk I/O",
			icon: "disk-io-symbolic",
			summary: [rate(this.diskIoTotal())],
			fraction: null,
			rows,
			series: [{ id: "io", label: "Throughput", tone: "neutral" }],
			windowSecs: this.windowFor("disk_throughput", FAST_WINDOW_SECS),
			zeroBased: true,
		};
	}

	private diskView(mount: string): SectionView {
		const [free, total] = this.diskCapacity.get(mount) ?? [0, 0];
		const used = Math.max(0, total - free);
		return {
			id: diskId(mount),
			title: this.diskName(mount),
			icon: "disk-symbolic",
			summary: [bytes(free), note("free")],
			fraction: total > 0 ? used / total : null,
			rows: [
				{ label: "Free", readings: [bytes(free), note(percentOf(free, total))] },
				{ label: "Used", readings: [bytes(used), note(percentOf(used, total))] },
				{ label: "Total", readings: [bytes(total), note("")] },
				{ label: "I/O", readings: [rate(this.diskIo.get(mount) ?? 0)] },
				{ label: "Mounted at", readings: [{ value: mount, width: W_NATURAL }] },
			],
			series: [{ id: diskId(mount), label: "Free", tone: "neutral", seed: { category: "disk_capacity", key: mount } }],
			windowSecs: this.windowFor("disk_capacity", CAPACITY_WINDOW_SECS),
			zeroBased: false,
		};
	}

	destroy(): void {
		if (this.proxy) {
			for (const id of this.dbusSignalIds) {
				this.proxy.disconnectSignal(id);
			}
			for (const id of this.gobjectSignalIds) {
				this.proxy.disconnect(id);
			}
		}
		this.menu.destroy();
		this.tooltip.destroy();
		this.button.destroy();
	}
}

let indicator: RealVitalsIndicator | null = null;

function init(): void {}

function enable(): void {
	indicator = new RealVitalsIndicator();
	GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
		indicator?.attach();
		return GLib.SOURCE_REMOVE;
	});
}

function disable(): void {
	indicator?.destroy();
	indicator = null;
}

// Shell 42's legacy `imports.*` loader calls these by name on the file's own
// top-level scope, invisible to TypeScript's unused-locals analysis.
void init;
void enable;
void disable;
