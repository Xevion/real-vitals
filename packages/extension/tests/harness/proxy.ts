import type { DiskCapacityStats, HistorySample, NetStats, VitalsProxy, VitalsSignalName } from "../../src/dbus.ts";

type SignalHandler = (proxy: VitalsProxy, senderName: string, args: any[]) => void;

/**
 * The daemon end of the bus, driven by hand. Properties are writable so a test
 * can stage what the proxy has cached before emitting `g-properties-changed`.
 */
export class FakeVitalsProxy {
	CpuPercent: number | null = null;
	MemUsedBytes: number | null = null;
	MemTotalBytes: number | null = null;
	NetInterfaces: Record<string, NetStats> | null = null;
	NetLabels: Record<string, string> | null = null;
	DiskCapacity: Record<string, DiskCapacityStats> | null = null;
	DiskThroughput: Record<string, number> | null = null;
	DiskLabels: Record<string, string> | null = null;
	DiskDisplay: string | null = "free";
	HistoryWindows: Record<string, number> | null = null;
	g_name_owner: string | null = ":1.42";

	history: HistorySample[] = [];
	/** Every GetHistory the extension asked for, in order. */
	readonly historyCalls: { category: string; key: string }[] = [];

	private readonly signalHandlers = new Map<number, { signal: string; callback: SignalHandler }>();
	private readonly propertyHandlers = new Map<number, { signal: string; callback: (proxy: VitalsProxy) => void }>();
	private nextId = 1;

	get connectionCount(): number {
		return this.signalHandlers.size + this.propertyHandlers.size;
	}

	GetHistoryRemote(
		category: string,
		key: string,
		callback: (result: [HistorySample[]] | null, error: Error | null) => void,
	): void {
		this.historyCalls.push({ category, key });
		callback([this.history], null);
	}

	ReloadConfigRemote(callback: (result: [] | null, error: Error | null) => void): void {
		callback([], null);
	}

	connectSignal(signal: VitalsSignalName, callback: SignalHandler): number {
		const id = this.nextId++;
		this.signalHandlers.set(id, { signal, callback });
		return id;
	}

	disconnectSignal(id: number): void {
		this.signalHandlers.delete(id);
	}

	connect(signal: string, callback: (proxy: VitalsProxy) => void): number {
		const id = this.nextId++;
		this.propertyHandlers.set(id, { signal, callback });
		return id;
	}

	disconnect(id: number): void {
		this.propertyHandlers.delete(id);
	}

	/** Fires one of the daemon's D-Bus signals with its argument list. */
	emitSignal(signal: VitalsSignalName, ...args: any[]): void {
		for (const handler of [...this.signalHandlers.values()]) {
			if (handler.signal === signal) handler.callback(this as unknown as VitalsProxy, ":1.42", args);
		}
	}

	/** Fires a GObject notification, after the caller has staged the properties. */
	notify(signal: "notify::g-name-owner" | "g-properties-changed"): void {
		for (const handler of [...this.propertyHandlers.values()]) {
			if (handler.signal === signal) handler.callback(this as unknown as VitalsProxy);
		}
	}

	asProxy(): VitalsProxy {
		return this as unknown as VitalsProxy;
	}
}
