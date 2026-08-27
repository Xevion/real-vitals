import { type DiskCapacityStats, type NetStats, type VitalsProxy, connectVitalsProxy, getHistory } from "./dbus.ts";
import { Sparkline } from "./sparkline.ts";

const { St, Clutter, GLib } = imports.gi;
const Main = imports.ui.main;
const PanelMenu = imports.ui.panelMenu;
const PopupMenu = imports.ui.popupMenu;

const SPARKLINE_WIDTH = 60;
const SPARKLINE_HEIGHT = 16;

function formatBps(bps: number): string {
	if (bps < 1024) return `${bps.toFixed(0)} B/s`;
	if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(1)} KiB/s`;
	return `${(bps / (1024 * 1024)).toFixed(1)} MiB/s`;
}

function formatDiskCapacity(free: number, total: number, mode: string): string {
	const gib = (bytes: number) => (bytes / 1024 ** 3).toFixed(1);
	switch (mode) {
		case "used_gib":
			return `${gib(total - free)} GiB used`;
		case "percent":
			return `${(((total - free) / total) * 100).toFixed(0)}%`;
		default:
			return `${gib(free)} GiB free`;
	}
}

interface VitalsMenuRow {
	// biome-ignore lint/suspicious/noExplicitAny: PopupMenu.PopupBaseMenuItem has no ambient type here
	item: any;
	// biome-ignore lint/suspicious/noExplicitAny: St.Label has no ambient type here
	label: any;
	// biome-ignore lint/suspicious/noExplicitAny: Sparkline has no ambient type here
	sparkline: any;
	historyCategory: string;
	historyKey: string;
}

class RealVitalsIndicator {
	private readonly button: InstanceType<typeof PanelMenu.Button>;
	private readonly label: InstanceType<typeof St.Label>;
	private readonly rows = new Map<string, VitalsMenuRow>();
	private proxy: VitalsProxy | null = null;
	private readonly dbusSignalIds: number[] = [];
	private readonly gobjectSignalIds: number[] = [];
	private diskDisplay = "free_gib";

	constructor() {
		this.button = new PanelMenu.Button(0.0, "real-vitals", false);
		this.label = new St.Label({
			text: "…",
			y_align: Clutter.ActorAlign.CENTER,
		});
		this.button.add_child(this.label);
		this.button.menu.connect("open-state-changed", (_menu: unknown, open: boolean) => {
			if (open) this.refreshSparklines();
		});
		Main.panel.addToStatusArea("real-vitals", this.button);
	}

	async attach(): Promise<void> {
		try {
			this.proxy = await connectVitalsProxy();
		} catch (error) {
			this.label.set_text("vitals: offline");
			logError(error, "real-vitals: failed to connect to real-vitalsd");
			return;
		}

		this.renderInitialState(this.proxy);
		this.wireSignals(this.proxy);
	}

	private renderInitialState(proxy: VitalsProxy): void {
		this.diskDisplay = proxy.DiskDisplay;
		this.updateSummary(proxy.CpuPercent, proxy.MemUsedBytes, proxy.MemTotalBytes);

		for (const [iface, stats] of Object.entries(proxy.NetInterfaces)) {
			this.upsertRow(`net:${iface}`, this.formatNetLine(iface, stats), "net_rx", iface);
		}
		for (const [mount, stats] of Object.entries(proxy.DiskCapacity)) {
			this.upsertRow(`disk-cap:${mount}`, this.formatDiskLine(mount, stats), "disk_capacity", mount);
		}
	}

	private wireSignals(proxy: VitalsProxy): void {
		this.gobjectSignalIds.push(
			proxy.connect("notify::g-name-owner", (p) => {
				if (!p.g_name_owner) {
					this.label.set_text("vitals: offline");
				}
			}),
		);

		// biome-ignore lint/suspicious/noExplicitAny: payload shape varies per D-Bus signal name
		this.dbusSignalIds.push(
			proxy.connectSignal("NetChanged", (_p, _sender, args: any[]) => {
				const [iface, rxBps, txBps] = args as [string, number, number];
				this.upsertRow(`net:${iface}`, this.formatNetLine(iface, [rxBps, txBps]), "net_rx", iface);
			}),
		);
		this.dbusSignalIds.push(
			proxy.connectSignal("NetInterfaceRemoved", (_p, _sender, args: any[]) => {
				const [iface] = args as [string];
				this.removeRow(`net:${iface}`);
			}),
		);
		this.dbusSignalIds.push(
			proxy.connectSignal("DiskCapacityUpdated", (_p, _sender, args: any[]) => {
				const [mount, freeBytes, totalBytes] = args as [string, number, number];
				this.upsertRow(`disk-cap:${mount}`, this.formatDiskLine(mount, [freeBytes, totalBytes]), "disk_capacity", mount);
			}),
		);
		this.dbusSignalIds.push(
			proxy.connectSignal("DiskMountRemoved", (_p, _sender, args: any[]) => {
				const [mount] = args as [string];
				this.removeRow(`disk-cap:${mount}`);
			}),
		);

		// CpuPercent/MemUsedBytes/MemTotalBytes ride the standard PropertiesChanged
		// mechanism rather than a custom signal.
		this.gobjectSignalIds.push(
			proxy.connect("g-properties-changed", (p) => {
				this.updateSummary(p.CpuPercent, p.MemUsedBytes, p.MemTotalBytes);
			}),
		);
	}

	private updateSummary(cpuPercent: number, memUsed: number, memTotal: number): void {
		const memPercent = memTotal > 0 ? (memUsed / memTotal) * 100 : 0;
		this.label.set_text(`${cpuPercent.toFixed(0)}%  ${memPercent.toFixed(0)}%`);
	}

	private formatNetLine(iface: string, [rxBps, txBps]: NetStats): string {
		return `${iface}  ↓${formatBps(rxBps)}  ↑${formatBps(txBps)}`;
	}

	private formatDiskLine(mount: string, [free, total]: DiskCapacityStats): string {
		return `${mount}  ${formatDiskCapacity(free, total, this.diskDisplay)}`;
	}

	private upsertRow(key: string, text: string, historyCategory: string, historyKey: string): void {
		const existing = this.rows.get(key);
		if (existing) {
			existing.label.set_text(text);
			return;
		}

		const item = new PopupMenu.PopupBaseMenuItem({ reactive: false, can_focus: false });
		const box = new St.BoxLayout({ vertical: false, x_expand: true });
		const label = new St.Label({ text, x_expand: true, y_align: Clutter.ActorAlign.CENTER });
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
