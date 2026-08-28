const { Gio } = imports.gi;

const SERVICE_NAME = "org.xevion.RealVitals";
const OBJECT_PATH = "/org/xevion/RealVitals";

const INTERFACE_XML = `
<node>
  <interface name="org.xevion.RealVitals1">
    <property name="CpuPercent" type="d" access="read"/>
    <property name="MemUsedBytes" type="t" access="read"/>
    <property name="MemTotalBytes" type="t" access="read"/>
    <property name="NetInterfaces" type="a{s(tt)}" access="read"/>
    <property name="NetLabels" type="a{ss}" access="read"/>
    <property name="DiskCapacity" type="a{s(tt)}" access="read"/>
    <property name="DiskThroughput" type="a{st}" access="read"/>
    <property name="DiskLabels" type="a{ss}" access="read"/>
    <property name="DiskDisplay" type="s" access="read"/>
    <property name="HistoryWindows" type="a{st}" access="read"/>
    <signal name="NetSampled">
      <arg type="a{s(tt)}" name="interfaces"/>
    </signal>
    <signal name="NetInterfaceAdded"><arg type="s" name="iface"/></signal>
    <signal name="NetInterfaceRemoved"><arg type="s" name="iface"/></signal>
    <signal name="DiskCapacityUpdated">
      <arg type="s" name="mount"/>
      <arg type="t" name="freeBytes"/>
      <arg type="t" name="totalBytes"/>
    </signal>
    <signal name="DiskThroughputSampled">
      <arg type="a{st}" name="mounts"/>
    </signal>
    <signal name="DiskMountAdded"><arg type="s" name="mount"/></signal>
    <signal name="DiskMountRemoved"><arg type="s" name="mount"/></signal>
    <method name="GetHistory">
      <arg type="s" name="category" direction="in"/>
      <arg type="s" name="key" direction="in"/>
      <arg type="a(td)" name="samples" direction="out"/>
    </method>
    <method name="ReloadConfig"/>
  </interface>
</node>`;

/** [rxBps, txBps] */
export type NetStats = [number, number];
/** [freeBytes, totalBytes] */
export type DiskCapacityStats = [number, number];
/** [unixTimestamp, value] */
export type HistorySample = [number, number];

/**
 * Rate signals carry the whole map on a fixed cadence. Per-key deltas mix one
 * fresh reading with stale ones and arrive at a rate set by the traffic rather
 * than the clock; neither survives being smoothed.
 */
export type VitalsSignalName =
	| "NetSampled"
	| "NetInterfaceAdded"
	| "NetInterfaceRemoved"
	| "DiskCapacityUpdated"
	| "DiskThroughputSampled"
	| "DiskMountAdded"
	| "DiskMountRemoved";

/**
 * Every property is nullable at runtime. GJS hands back null for any property
 * the proxy has not cached yet, which happens on the first PropertiesChanged
 * after the daemon restarts and for any property that signal did not carry.
 * Read them through `snapshot()` rather than touching these directly.
 */
export interface VitalsProxy {
	readonly CpuPercent: number | null;
	readonly MemUsedBytes: number | null;
	readonly MemTotalBytes: number | null;
	readonly NetInterfaces: Record<string, NetStats> | null;
	readonly NetLabels: Record<string, string> | null;
	readonly DiskCapacity: Record<string, DiskCapacityStats> | null;
	readonly DiskThroughput: Record<string, number> | null;
	readonly DiskLabels: Record<string, string> | null;
	readonly DiskDisplay: string | null;
	readonly HistoryWindows: Record<string, number> | null;
	readonly g_name_owner: string | null;

	GetHistoryRemote(
		category: string,
		key: string,
		callback: (result: [HistorySample[]] | null, error: Error | null) => void,
	): void;
	ReloadConfigRemote(callback: (result: [] | null, error: Error | null) => void): void;

	connectSignal(
		signal: VitalsSignalName,
		callback: (proxy: VitalsProxy, senderName: string, args: any[]) => void,
	): number;
	disconnectSignal(id: number): void;
	connect(signal: "notify::g-name-owner", callback: (proxy: VitalsProxy) => void): number;
	connect(signal: "g-properties-changed", callback: (proxy: VitalsProxy) => void): number;
	disconnect(id: number): void;
}

const ProxyWrapper = Gio.DBusProxy.makeProxyWrapper(INTERFACE_XML);

export function connectVitalsProxy(): Promise<VitalsProxy> {
	return new Promise((resolve, reject) => {
		new ProxyWrapper(Gio.DBus.session, SERVICE_NAME, OBJECT_PATH, (proxy: VitalsProxy, error: Error | null) => {
			if (error) {
				reject(error);
			} else {
				resolve(proxy);
			}
		});
	});
}

export interface VitalsSnapshot {
	cpuPercent: number | null;
	memUsedBytes: number | null;
	memTotalBytes: number | null;
	netInterfaces: Record<string, NetStats> | null;
	netLabels: Record<string, string> | null;
	diskCapacity: Record<string, DiskCapacityStats> | null;
	diskThroughput: Record<string, number> | null;
	diskLabels: Record<string, string> | null;
	historyWindows: Record<string, number> | null;
}

function num(value: number | null | undefined): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function map<T>(value: Record<string, T> | null | undefined): Record<string, T> | null {
	return value && typeof value === "object" ? value : null;
}

/**
 * Reads the proxy's cached properties, normalising every absent or malformed
 * one to null. A null field means "no news", not "zero" — callers keep their
 * previous value rather than rendering a bogus reading.
 */
export function snapshot(proxy: VitalsProxy): VitalsSnapshot {
	return {
		cpuPercent: num(proxy.CpuPercent),
		memUsedBytes: num(proxy.MemUsedBytes),
		memTotalBytes: num(proxy.MemTotalBytes),
		netInterfaces: map(proxy.NetInterfaces),
		netLabels: map(proxy.NetLabels),
		diskCapacity: map(proxy.DiskCapacity),
		diskThroughput: map(proxy.DiskThroughput),
		diskLabels: map(proxy.DiskLabels),
		historyWindows: map(proxy.HistoryWindows),
	};
}

export function getHistory(proxy: VitalsProxy, category: string, key: string): Promise<HistorySample[]> {
	return new Promise((resolve, reject) => {
		proxy.GetHistoryRemote(category, key, (result, error) => {
			if (error || !result) {
				reject(error ?? new Error("GetHistory returned no result"));
			} else {
				resolve(result[0]);
			}
		});
	});
}
