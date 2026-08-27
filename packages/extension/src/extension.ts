import { connectVitalsProxy, type DiskCapacityStats, getHistory, type NetStats, type VitalsProxy } from "./dbus.ts";
import { formatBytes, formatBytesLong, formatPercent } from "./format.ts";
import { PanelGroup, Tooltip, type ValueLabel } from "./panel.ts";
import { Smoother } from "./smoothing.ts";
import { Sparkline } from "./sparkline.ts";

const { St, Clutter, GLib } = imports.gi;
const Main = imports.ui.main;
const PanelMenu = imports.ui.panelMenu;
const PopupMenu = imports.ui.popupMenu;

const SPARKLINE_WIDTH = 72;
const SPARKLINE_HEIGHT = 16;

/** Rates are normalised against a rolling ceiling; this is its floor, so idle links read as empty. */
const RATE_CEILING_FLOOR = 1024 * 1024;
const RATE_CEILING_DECAY = 0.995;

const NO_VALUE = "    -";

const CPU_SMOOTHING = { window: 15, alpha: 0.35, deadband: 0.75 };
const MEMORY_SMOOTHING = { window: 5, alpha: 0.5, deadband: 32 * 1024 ** 2 };
const RATE_SMOOTHING = { window: 5, alpha: 0.45, deadband: 0 };

interface DiskPanelEntry {
	group: PanelGroup;
	tag: ValueLabel;
	value: ValueLabel;
	bar: any;
}

interface VitalsMenuRow {
	item: any;
	label: any;
	sparkline: any;
	historyCategory: string;
	historyKey: string;
}

/**
 * Tracks a rolling ceiling for an unbounded rate so its meter still conveys
 * "busy vs idle" without a fixed link-speed assumption.
 */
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

class RealVitalsIndicator {
	private readonly button: any;
	private readonly panelBox: any;
	private readonly tooltip = new Tooltip();

	private readonly cpuGroup = new PanelGroup("cpu-symbolic");
	private readonly cpuValue: ValueLabel;
	private readonly cpuBar: any;
	private readonly cpuSmoother = new Smoother(CPU_SMOOTHING);
	private cpuRaw = 0;

	private readonly memGroup = new PanelGroup("memory-symbolic");
	private readonly memValue: ValueLabel;
	private readonly memBar: any;
	private readonly memSmoother = new Smoother(MEMORY_SMOOTHING);
	private memUsed = 0;
	private memTotal = 0;

	private readonly netGroup = new PanelGroup("network-symbolic");
	private readonly netRxValue: ValueLabel;
	private readonly netTxValue: ValueLabel;
	private readonly netBar: any;
	private readonly netRxSmoother = new Smoother(RATE_SMOOTHING);
	private readonly netTxSmoother = new Smoother(RATE_SMOOTHING);
	private readonly netScale = new RateScale();
	private readonly netStats = new Map<string, NetStats>();

	private readonly ioGroup = new PanelGroup("disk-io-symbolic");
	private readonly ioValue: ValueLabel;
	private readonly ioBar: any;
	private readonly ioSmoother = new Smoother(RATE_SMOOTHING);
	private readonly ioScale = new RateScale();
	private readonly diskIo = new Map<string, number>();

	private readonly diskEntries = new Map<string, DiskPanelEntry>();
	private readonly diskCapacity = new Map<string, DiskCapacityStats>();
	private readonly rows = new Map<string, VitalsMenuRow>();
	private readonly dbusSignalIds: number[] = [];
	private readonly gobjectSignalIds: number[] = [];
	private proxy: VitalsProxy | null = null;
	private diskLabels: Record<string, string> = {};

	constructor() {
		this.button = new PanelMenu.Button(0.0, "real-vitals", false);
		this.button.add_style_class_name("real-vitals-button");

		this.cpuValue = this.cpuGroup.addPercent();
		this.cpuBar = this.cpuGroup.addBar();
		this.cpuGroup.attachTooltip(this.tooltip, () => this.cpuTooltip());

		this.memValue = this.memGroup.addValue();
		this.memBar = this.memGroup.addBar();
		this.memGroup.attachTooltip(this.tooltip, () => this.memoryTooltip());

		this.netRxValue = this.netGroup.addRate("down");
		this.netTxValue = this.netGroup.addRate("up");
		this.netBar = this.netGroup.addBar();
		this.netGroup.attachTooltip(this.tooltip, () => this.networkTooltip());

		this.ioValue = this.ioGroup.addValue();
		this.ioBar = this.ioGroup.addBar();
		this.ioGroup.attachTooltip(this.tooltip, () => this.diskIoTooltip());

		this.panelBox = new St.BoxLayout({ vertical: false, style_class: "real-vitals-panel" });
		for (const group of [this.cpuGroup, this.memGroup, this.netGroup, this.ioGroup]) {
			this.panelBox.add_child(group.actor);
		}
		this.button.add_child(this.panelBox);
		this.setOffline();

		this.button.menu.connect("open-state-changed", (_menu: unknown, open: boolean) => {
			if (open) {
				this.tooltip.hide();
				this.refreshSparklines();
			}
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

		this.renderInitialState(this.proxy);
		this.wireSignals(this.proxy);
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

	private renderInitialState(proxy: VitalsProxy): void {
		this.diskLabels = proxy.DiskLabels;
		this.updateCpu(proxy.CpuPercent);
		this.updateMemory(proxy.MemUsedBytes, proxy.MemTotalBytes);

		for (const [iface, stats] of Object.entries(proxy.NetInterfaces)) {
			this.netStats.set(iface, stats);
			this.upsertRow(`net:${iface}`, this.formatNetLine(iface, stats), "net_rx", iface);
		}
		this.updateNet();

		for (const [mount, bps] of Object.entries(proxy.DiskThroughput)) {
			this.diskIo.set(mount, bps);
			this.upsertRow(`disk-io:${mount}`, this.formatIoLine(mount, bps), "disk_throughput", mount);
		}
		this.updateDiskIo();

		for (const mount of sortMounts(Object.keys(proxy.DiskCapacity))) {
			const stats = proxy.DiskCapacity[mount];
			if (stats) this.updateDiskCapacity(mount, stats);
		}

		this.upsertRow("cpu", "CPU", "cpu", "total");
		this.upsertRow("memory", "Memory", "memory", "used");
	}

	private wireSignals(proxy: VitalsProxy): void {
		this.gobjectSignalIds.push(
			proxy.connect("notify::g-name-owner", (p) => {
				if (!p.g_name_owner) this.setOffline();
			}),
		);
		this.gobjectSignalIds.push(
			proxy.connect("g-properties-changed", (p) => {
				this.updateCpu(p.CpuPercent);
				this.updateMemory(p.MemUsedBytes, p.MemTotalBytes);
				this.applyDiskLabels(p.DiskLabels);
			}),
		);

		this.dbusSignalIds.push(
			proxy.connectSignal("NetChanged", (_p, _sender, args: any[]) => {
				const [iface, rxBps, txBps] = args as [string, number, number];
				this.netStats.set(iface, [rxBps, txBps]);
				this.updateNet();
				this.upsertRow(`net:${iface}`, this.formatNetLine(iface, [rxBps, txBps]), "net_rx", iface);
			}),
		);
		this.dbusSignalIds.push(
			proxy.connectSignal("NetInterfaceRemoved", (_p, _sender, args: any[]) => {
				const [iface] = args as [string];
				this.netStats.delete(iface);
				this.updateNet();
				this.removeRow(`net:${iface}`);
			}),
		);
		this.dbusSignalIds.push(
			proxy.connectSignal("DiskThroughputUpdated", (_p, _sender, args: any[]) => {
				const [mount, ioBps] = args as [string, number];
				this.diskIo.set(mount, ioBps);
				this.updateDiskIo();
				this.upsertRow(`disk-io:${mount}`, this.formatIoLine(mount, ioBps), "disk_throughput", mount);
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
				this.updateDiskIo();
				this.removeDiskEntry(mount);
				this.removeRow(`disk-cap:${mount}`);
				this.removeRow(`disk-io:${mount}`);
			}),
		);
	}

	private updateCpu(percent: number): void {
		this.cpuRaw = percent;
		this.cpuSmoother.push(percent);
		this.cpuValue.set(formatPercent(this.cpuSmoother.display));
		this.cpuBar.setFraction(percent / 100);
	}

	private updateMemory(used: number, total: number): void {
		if (total <= 0) return;
		this.memUsed = used;
		this.memTotal = total;
		this.memSmoother.push(used);
		this.memValue.set(formatBytes(total - this.memSmoother.display));
		this.memBar.setFraction(used / total);
	}

	private updateNet(): void {
		const [rx, tx] = this.netTotals();
		this.netRxSmoother.push(rx);
		this.netTxSmoother.push(tx);
		this.netRxValue.set(formatBytes(this.netRxSmoother.display));
		this.netTxValue.set(formatBytes(this.netTxSmoother.display));
		this.netBar.setFraction(this.netScale.fractionOf(rx + tx));
	}

	private updateDiskIo(): void {
		const total = this.diskIoTotal();
		this.ioSmoother.push(total);
		this.ioValue.set(formatBytes(this.ioSmoother.display));
		this.ioBar.setFraction(this.ioScale.fractionOf(total));
	}

	private updateDiskCapacity(mount: string, [free, total]: DiskCapacityStats): void {
		this.diskCapacity.set(mount, [free, total]);
		this.upsertRow(`disk-cap:${mount}`, this.formatDiskLine(mount, free), "disk_capacity", mount);

		let entry = this.diskEntries.get(mount);
		if (!entry) {
			const group = new PanelGroup("disk-symbolic");
			const tag = group.addTag(this.diskName(mount));
			const value = group.addValue();
			const bar = group.addBar();
			group.attachTooltip(this.tooltip, () => this.diskTooltip(mount));
			this.panelBox.add_child(group.actor);
			entry = { group, tag, value, bar };
			this.diskEntries.set(mount, entry);
		}

		entry.value.set(formatBytes(free));
		entry.bar.setFraction((total - free) / total);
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

	private cpuTooltip(): string {
		return `CPU — ${this.cpuSmoother.display.toFixed(0)}% sustained, ${this.cpuRaw.toFixed(0)}% right now`;
	}

	private memoryTooltip(): string {
		if (this.memTotal <= 0) return "Memory — waiting for data";
		const percent = Math.round((this.memUsed / this.memTotal) * 100);
		return [
			`Memory — ${formatBytesLong(this.memTotal - this.memUsed)} free`,
			`${formatBytesLong(this.memUsed)} of ${formatBytesLong(this.memTotal)} used (${percent}%)`,
		].join("\n");
	}

	private networkTooltip(): string {
		const [rx, tx] = this.netTotals();
		const lines = [`Network — ↓ ${formatBytesLong(rx)}/s   ↑ ${formatBytesLong(tx)}/s`];
		for (const [iface, [ifaceRx, ifaceTx]] of this.netStats) {
			lines.push(`${iface}   ↓ ${formatBytesLong(ifaceRx)}/s   ↑ ${formatBytesLong(ifaceTx)}/s`);
		}
		return lines.join("\n");
	}

	private diskIoTooltip(): string {
		const lines = [`Disk I/O — ${formatBytesLong(this.diskIoTotal())}/s total`];
		for (const [mount, bps] of this.diskIo) {
			lines.push(`${this.diskName(mount)}   ${formatBytesLong(bps)}/s`);
		}
		return lines.join("\n");
	}

	private diskTooltip(mount: string): string {
		const stats = this.diskCapacity.get(mount);
		if (!stats) return `${this.diskName(mount)} — mounted at ${mount}`;
		const [free, total] = stats;
		const percent = Math.round(((total - free) / total) * 100);
		return [
			`${this.diskName(mount)} — mounted at ${mount}`,
			`${formatBytesLong(free)} free of ${formatBytesLong(total)}`,
			`${formatBytesLong(total - free)} used (${percent}%)`,
		].join("\n");
	}

	private formatNetLine(iface: string, [rxBps, txBps]: NetStats): string {
		return `${iface}  ↓${formatBytes(rxBps)}/s  ↑${formatBytes(txBps)}/s`;
	}

	private formatIoLine(mount: string, ioBps: number): string {
		return `${this.diskName(mount)}  ${formatBytes(ioBps)}/s`;
	}

	private formatDiskLine(mount: string, free: number): string {
		return `${this.diskName(mount)}  ${formatBytes(free)} free`;
	}

	private upsertRow(key: string, text: string, historyCategory: string, historyKey: string): void {
		const existing = this.rows.get(key);
		if (existing) {
			existing.label.set_text(text);
			return;
		}

		const item = new PopupMenu.PopupBaseMenuItem({ reactive: false, can_focus: false });
		const box = new St.BoxLayout({ vertical: false, x_expand: true });
		const label = new St.Label({
			text,
			style_class: "real-vitals-menu-label",
			x_expand: true,
			y_align: Clutter.ActorAlign.CENTER,
		});
		const sparkline = new Sparkline({ width: SPARKLINE_WIDTH, height: SPARKLINE_HEIGHT });
		box.add_child(label);
		box.add_child(sparkline);
		item.add_child(box);

		this.button.menu.addMenuItem(item);
		this.rows.set(key, { item, label, sparkline, historyCategory, historyKey });
	}

	private removeRow(key: string): void {
		const row = this.rows.get(key);
		if (row) {
			row.item.destroy();
			this.rows.delete(key);
		}
	}

	private refreshSparklines(): void {
		const proxy = this.proxy;
		if (!proxy) return;

		for (const row of this.rows.values()) {
			getHistory(proxy, row.historyCategory, row.historyKey)
				.then((samples) => row.sparkline.setValues(samples.map(([, value]) => value)))
				.catch((error: Error) => logError(error, "real-vitals: GetHistory failed"));
		}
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
