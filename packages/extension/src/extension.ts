import { RenderClock } from "./clock.ts";
import {
	connectVitalsProxy,
	type DiskCapacityStats,
	getHistory,
	type NetStats,
	snapshot,
	type VitalsProxy,
	type VitalsSnapshot,
} from "./dbus.ts";
import { VitalsMenu } from "./menu.ts";
import { CAPACITY_PROFILE, CPU_PROFILE, MEMORY_PROFILE, Metric, MetricGroup, RATE_PROFILE } from "./metric.ts";
import {
	asText,
	asValue,
	type Reading,
	type SectionView,
	type StatRow,
	type Tone,
	W_BYTES,
	W_NATURAL,
	W_NOTE,
	W_PERCENT,
	W_RATE,
} from "./model.ts";
import { PanelGroup, type TextLabel, type ValueLabel } from "./panel.ts";
import { axisLabel, DETAIL_BYTES, DETAIL_PERCENT, DETAIL_RATE, NOTE_PERCENT } from "./quantize.ts";
import { AdaptiveScale, FixedScale, NoScale } from "./scale.ts";
import { SeriesStore } from "./series.ts";
import type { PlotAxis } from "./sparkline.ts";
import { Tooltip } from "./widgets.ts";

const { St, GLib } = imports.gi;
const Main = imports.ui.main;
const PanelMenu = imports.ui.panelMenu;

/** Rates are normalised against a rolling ceiling; this is its floor, so idle links read as empty. */
const RATE_CEILING_FLOOR = 1024 * 1024;
/** How long a burst keeps inflating the rate bars' ceiling after it has passed. */
const RATE_CEILING_HALF_LIFE_MS = 20_000;

/** Byte-rate graphs label their axis in compact units, over the same idle floor as the bars. */
const RATE_AXIS: PlotAxis = { label: (value: number) => axisLabel(value, "/s"), floor: RATE_CEILING_FLOOR };

/** Fallback plot windows, used only until the daemon reports its own retention. */
const FAST_WINDOW_SECS = 60;
const CAPACITY_WINDOW_SECS = 1800;

const NO_VALUE = "    -";

/** Section id namespace for per-mount capacity, keyed by mount point. */
const DISK_PREFIX = "disk:";

function diskId(mount: string): string {
	return `${DISK_PREFIX}${mount}`;
}

function rateScale(): AdaptiveScale {
	return new AdaptiveScale(RATE_CEILING_FLOOR, RATE_CEILING_HALF_LIFE_MS);
}

interface DiskPanelEntry {
	group: PanelGroup;
	tag: TextLabel;
	value: ValueLabel;
	bar: any;
	metric: Metric;
	scale: FixedScale;
	total: number;
}

function sortMounts(mounts: string[]): string[] {
	return [...mounts].sort((a, b) => {
		if (a === "/") return -1;
		if (b === "/") return 1;
		return a.localeCompare(b);
	});
}

/**
 * Repeats a panel reading verbatim. Two sticky formatters fed the same number
 * can hold adjacent bands, and a tooltip disagreeing with the label above it
 * reads as a bug.
 */
function echo(label: ValueLabel, width: number, glyph?: string, tone?: Tone): Reading {
	return { glyph, tone, readout: asText(label.text), width };
}

function bytes(amount: number): Reading {
	return { readout: asValue(amount, DETAIL_BYTES), width: W_BYTES };
}

function rate(amount: number, glyph?: string, tone?: Tone): Reading {
	return { glyph, tone, readout: asValue(amount, DETAIL_RATE), width: W_RATE };
}

function percent(amount: number): Reading {
	return { readout: asValue(amount, DETAIL_PERCENT), width: W_PERCENT };
}

function note(text: string): Reading {
	return { readout: asText(text), width: W_NOTE };
}

/** A share of a whole, shown beside the figure it is a share of. */
function share(part: number, whole: number): Reading {
	return {
		readout: whole > 0 ? asValue((part / whole) * 100, NOTE_PERCENT) : asText("—"),
		width: W_NOTE,
	};
}

class RealVitalsIndicator {
	private readonly button: any;
	private readonly panelBox: any;
	private readonly clock = new RenderClock();
	private readonly tooltip = new Tooltip(() => this.clock.wake());
	private readonly store: SeriesStore;
	private readonly menu: VitalsMenu;

	private readonly cpuGroup = new PanelGroup("cpu", "cpu-symbolic");
	private readonly cpuValue: ValueLabel;
	private readonly cpuBar: any;
	private readonly cpu = new Metric(CPU_PROFILE, new FixedScale(100));

	private readonly memGroup = new PanelGroup("memory", "memory-symbolic");
	private readonly memValue: ValueLabel;
	private readonly memBar: any;
	private readonly memScale = new FixedScale(0);
	private readonly mem: Metric;
	private memTotal = 0;

	private readonly netGroup = new PanelGroup("network", "network-symbolic");
	private readonly netRxValue: ValueLabel;
	private readonly netTxValue: ValueLabel;
	private readonly netBar: any;
	private readonly netRx = new Metric(RATE_PROFILE, new NoScale());
	private readonly netTx = new Metric(RATE_PROFILE, new NoScale());
	private readonly netTotal = new Metric(RATE_PROFILE, rateScale());
	private readonly netRxByIface = new MetricGroup(RATE_PROFILE, () => new NoScale());
	private readonly netTxByIface = new MetricGroup(RATE_PROFILE, () => new NoScale());
	private readonly netStats = new Map<string, NetStats>();

	private readonly ioGroup = new PanelGroup("disk-io", "disk-io-symbolic");
	private readonly ioValue: ValueLabel;
	private readonly ioBar: any;
	private readonly io = new Metric(RATE_PROFILE, rateScale());
	private readonly ioByMount = new MetricGroup(RATE_PROFILE, () => new NoScale());
	private readonly diskIo = new Map<string, number>();

	private readonly diskEntries = new Map<string, DiskPanelEntry>();
	private readonly diskCapacity = new Map<string, DiskCapacityStats>();
	private readonly dbusSignalIds: number[] = [];
	private readonly gobjectSignalIds: number[] = [];
	private proxy: VitalsProxy | null = null;
	private diskLabels: Record<string, string> = {};
	private netLabels: Record<string, string> = {};
	private historyWindows: Record<string, number> = {};
	private online = false;

	constructor() {
		this.button = new PanelMenu.Button(0.0, "real-vitals", false);
		this.button.add_style_class_name("real-vitals-button");

		this.mem = new Metric(MEMORY_PROFILE, this.memScale);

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
			this.clock.wake();
		});

		this.clock.add((dtMs) => this.paint(dtMs));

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
		this.online = false;
		this.cpuValue.set(NO_VALUE);
		this.memValue.set(NO_VALUE);
		this.netRxValue.set(NO_VALUE);
		this.netTxValue.set(NO_VALUE);
		this.ioValue.set(NO_VALUE);
		for (const entry of this.diskEntries.values()) {
			entry.value.set(NO_VALUE);
		}
	}

	/**
	 * Advances every metric by the elapsed frame and repaints from the result.
	 * Samples only set targets; this is the one place anything is written.
	 * Returns whether anything is still moving, which lets the clock idle down.
	 */
	private paint(dtMs: number): boolean {
		if (!this.online) return false;
		let moving = this.paintCpu(dtMs);
		moving = this.paintMemory(dtMs) || moving;
		moving = this.paintNetwork(dtMs) || moving;
		moving = this.paintDiskIo(dtMs) || moving;
		moving = this.paintVolumes(dtMs) || moving;
		return this.refreshLiveViews() || moving;
	}

	private paintCpu(dtMs: number): boolean {
		const moving = this.cpu.advance(dtMs);
		this.cpuValue.setValue(this.cpu.at("text"));
		return this.cpuBar.setFraction(this.cpu.fraction, dtMs) || moving;
	}

	private paintMemory(dtMs: number): boolean {
		const moving = this.mem.advance(dtMs);
		this.memValue.setValue(Math.max(0, this.memTotal - this.mem.at("text")));
		return this.memBar.setFraction(this.mem.fraction, dtMs) || moving;
	}

	private paintNetwork(dtMs: number): boolean {
		let moving = this.netRx.advance(dtMs);
		moving = this.netTx.advance(dtMs) || moving;
		moving = this.netTotal.advance(dtMs) || moving;
		moving = this.netRxByIface.advance(dtMs) || moving;
		moving = this.netTxByIface.advance(dtMs) || moving;
		this.netRxValue.setValue(this.netRx.at("text"));
		this.netTxValue.setValue(this.netTx.at("text"));
		return this.netBar.setFraction(this.netTotal.fraction, dtMs) || moving;
	}

	private paintDiskIo(dtMs: number): boolean {
		let moving = this.io.advance(dtMs);
		moving = this.ioByMount.advance(dtMs) || moving;
		this.ioValue.setValue(this.io.at("text"));
		return this.ioBar.setFraction(this.io.fraction, dtMs) || moving;
	}

	private paintVolumes(dtMs: number): boolean {
		let moving = false;
		for (const entry of this.diskEntries.values()) {
			moving = entry.metric.advance(dtMs) || moving;
			entry.value.setValue(Math.max(0, entry.total - entry.metric.at("text")));
			moving = entry.bar.setFraction(entry.metric.fraction, dtMs) || moving;
		}
		return moving;
	}

	/** Repaints tooltip and menu on the panel's frame, holding the clock active. */
	private refreshLiveViews(): boolean {
		if (!this.tooltip.visible && !this.button.menu.isOpen) return false;
		this.tooltip.refresh();
		if (this.button.menu.isOpen) this.menu.refresh(this.buildViews());
		return true;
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
		if (state.netInterfaces) this.updateNet(state.netInterfaces);
		if (state.diskThroughput) this.updateDiskIo(state.diskThroughput);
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
			proxy.connectSignal("NetSampled", (_p, _sender, args: any[]) => {
				const [interfaces] = args as [Record<string, NetStats>];
				this.updateNet(interfaces);
			}),
		);
		this.dbusSignalIds.push(
			proxy.connectSignal("NetInterfaceRemoved", (_p, _sender, args: any[]) => {
				const [iface] = args as [string];
				this.netStats.delete(iface);
				this.netRxByIface.drop(iface);
				this.netTxByIface.drop(iface);
			}),
		);
		this.dbusSignalIds.push(
			proxy.connectSignal("DiskThroughputSampled", (_p, _sender, args: any[]) => {
				const [mounts] = args as [Record<string, number>];
				this.updateDiskIo(mounts);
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
				this.ioByMount.drop(mount);
				this.store.drop(diskId(mount));
				this.removeDiskEntry(mount);
			}),
		);
	}

	/** Records a fresh target and asks the clock for frames; it does not paint. */
	private sampled(): void {
		this.online = true;
		this.clock.wake();
	}

	private updateCpu(percent: number): void {
		this.cpu.sample(percent);
		this.store.push("cpu", this.windowFor("cpu", FAST_WINDOW_SECS), percent);
		this.sampled();
	}

	private updateMemory(used: number, total: number): void {
		if (total <= 0) return;
		this.memTotal = total;
		this.memScale.setMax(total);
		this.mem.sample(used);
		this.store.push("memory", this.windowFor("memory", FAST_WINDOW_SECS), used);
		this.sampled();
	}

	private updateNet(interfaces: Record<string, NetStats>): void {
		this.netStats.clear();
		for (const [iface, stats] of Object.entries(interfaces)) {
			this.netStats.set(iface, stats);
		}

		const live = [...this.netStats.keys()];
		this.netRxByIface.retain(live);
		this.netTxByIface.retain(live);
		for (const [iface, [ifaceRx, ifaceTx]] of this.netStats) {
			this.netRxByIface.sample(iface, ifaceRx);
			this.netTxByIface.sample(iface, ifaceTx);
		}

		const [rx, tx] = this.netTotals();
		this.netRx.sample(rx);
		this.netTx.sample(tx);
		this.netTotal.sample(rx + tx);

		const window = this.windowFor("net_rx", FAST_WINDOW_SECS);
		this.store.push("net.rx", window, rx);
		this.store.push("net.tx", window, tx);
		this.sampled();
	}

	private updateDiskIo(mounts: Record<string, number>): void {
		this.diskIo.clear();
		for (const [mount, bps] of Object.entries(mounts)) {
			this.diskIo.set(mount, bps);
		}

		this.ioByMount.retain(this.diskIo.keys());
		for (const [mount, bps] of this.diskIo) {
			this.ioByMount.sample(mount, bps);
		}

		const total = this.diskIoTotal();
		this.io.sample(total);
		this.store.push("io", this.windowFor("disk_throughput", FAST_WINDOW_SECS), total);
		this.sampled();
	}

	private updateDiskCapacity(mount: string, [free, total]: DiskCapacityStats): void {
		this.diskCapacity.set(mount, [free, total]);
		this.store.push(diskId(mount), this.windowFor("disk_capacity", CAPACITY_WINDOW_SECS), free);

		const entry = this.diskEntries.get(mount) ?? this.addDiskEntry(mount);
		entry.total = total;
		entry.scale.setMax(total);
		entry.metric.sample(Math.max(0, total - free));
		this.sampled();
	}

	private addDiskEntry(mount: string): DiskPanelEntry {
		const group = new PanelGroup(diskId(mount), "disk-symbolic");
		const scale = new FixedScale(0);
		const entry: DiskPanelEntry = {
			group,
			tag: group.addTag(this.diskName(mount)),
			value: group.addValue(),
			bar: group.addBar(),
			metric: new Metric(CAPACITY_PROFILE, scale),
			scale,
			total: 0,
		};
		group.attachTooltip(this.tooltip, () => this.viewFor(group.sectionId));
		this.panelBox.add_child(group.actor);
		this.diskEntries.set(mount, entry);
		return entry;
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
		const sustained = this.cpu.at("detail");
		const current = this.cpu.at("bar");
		return {
			id: "cpu",
			title: "CPU",
			icon: "cpu-symbolic",
			summary: [echo(this.cpuValue, W_PERCENT)],
			fraction: current / 100,
			rows: [
				{ label: "Sustained", readings: [percent(sustained)] },
				{ label: "Right now", readings: [percent(current)] },
				{ label: "Idle", readings: [percent(Math.max(0, 100 - current))] },
			],
			series: [{ id: "cpu", label: "Busy", tone: "neutral", seed: { category: "cpu", key: "total" } }],
			windowSecs: this.windowFor("cpu", FAST_WINDOW_SECS),
			zeroBased: true,
		};
	}

	private memoryView(): SectionView {
		const used = this.mem.at("detail");
		const free = Math.max(0, this.memTotal - used);
		return {
			id: "memory",
			title: "Memory",
			icon: "memory-symbolic",
			summary: [echo(this.memValue, W_BYTES), note("free")],
			fraction: this.memTotal > 0 ? used / this.memTotal : null,
			rows: [
				{ label: "Free", readings: [bytes(free), share(free, this.memTotal)] },
				{ label: "Used", readings: [bytes(used), share(used, this.memTotal)] },
				{ label: "Total", readings: [bytes(this.memTotal), note("")] },
			],
			series: [{ id: "memory", label: "Used", tone: "neutral", seed: { category: "memory", key: "used" } }],
			windowSecs: this.windowFor("memory", FAST_WINDOW_SECS),
			zeroBased: false,
		};
	}

	private networkView(): SectionView {
		const rows: StatRow[] = [];
		for (const iface of this.netStats.keys()) {
			rows.push({
				label: this.netName(iface),
				readings: [
					rate(this.netRxByIface.at(iface, "detail"), "↓", "down"),
					rate(this.netTxByIface.at(iface, "detail"), "↑", "up"),
				],
			});
		}
		rows.push({
			label: "Total",
			readings: [rate(this.netRx.at("detail"), "↓", "down"), rate(this.netTx.at("detail"), "↑", "up")],
		});

		return {
			id: "network",
			title: "Network",
			icon: "network-symbolic",
			summary: [echo(this.netRxValue, W_RATE, "↓", "down"), echo(this.netTxValue, W_RATE, "↑", "up")],
			fraction: null,
			rows,
			series: [
				{ id: "net.rx", label: "↓ Download", tone: "down", side: "top" },
				{ id: "net.tx", label: "↑ Upload", tone: "up", side: "bottom" },
			],
			windowSecs: this.windowFor("net_rx", FAST_WINDOW_SECS),
			zeroBased: true,
			axis: RATE_AXIS,
		};
	}

	private diskIoView(): SectionView {
		const rows: StatRow[] = [];
		for (const mount of this.diskIo.keys()) {
			rows.push({ label: this.diskName(mount), readings: [rate(this.ioByMount.at(mount, "detail"))] });
		}
		rows.push({ label: "Total", readings: [rate(this.io.at("detail"))] });

		return {
			id: "disk-io",
			title: "Disk I/O",
			icon: "disk-io-symbolic",
			summary: [echo(this.ioValue, W_BYTES)],
			fraction: null,
			rows,
			series: [{ id: "io", label: "Throughput", tone: "neutral" }],
			windowSecs: this.windowFor("disk_throughput", FAST_WINDOW_SECS),
			zeroBased: true,
			axis: RATE_AXIS,
		};
	}

	private diskView(mount: string): SectionView {
		const entry = this.diskEntries.get(mount);
		const total = entry?.total ?? 0;
		const used = Math.min(total, entry?.metric.at("detail") ?? 0);
		const free = Math.max(0, total - used);
		return {
			id: diskId(mount),
			title: this.diskName(mount),
			icon: "disk-symbolic",
			summary: entry ? [echo(entry.value, W_BYTES), note("free")] : [],
			fraction: total > 0 ? used / total : null,
			rows: [
				{ label: "Free", readings: [bytes(free), share(free, total)] },
				{ label: "Used", readings: [bytes(used), share(used, total)] },
				{ label: "Total", readings: [bytes(total), note("")] },
				{ label: "I/O", readings: [rate(this.ioByMount.at(mount, "detail"))] },
				{ label: "Mounted at", readings: [{ readout: asText(mount), width: W_NATURAL }] },
			],
			series: [{ id: diskId(mount), label: "Free", tone: "neutral", seed: { category: "disk_capacity", key: mount } }],
			windowSecs: this.windowFor("disk_capacity", CAPACITY_WINDOW_SECS),
			zeroBased: false,
		};
	}

	destroy(): void {
		this.clock.destroy();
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
