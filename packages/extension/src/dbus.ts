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
    <property name="DiskCapacity" type="a{s(tt)}" access="read"/>
    <property name="DiskThroughput" type="a{st}" access="read"/>
    <property name="DiskLabels" type="a{ss}" access="read"/>
    <property name="DiskDisplay" type="s" access="read"/>
    <signal name="NetChanged">
      <arg type="s" name="iface"/>
      <arg type="t" name="rxBps"/>
      <arg type="t" name="txBps"/>
    </signal>
    <signal name="NetInterfaceAdded"><arg type="s" name="iface"/></signal>
    <signal name="NetInterfaceRemoved"><arg type="s" name="iface"/></signal>
    <signal name="DiskCapacityUpdated">
      <arg type="s" name="mount"/>
      <arg type="t" name="freeBytes"/>
      <arg type="t" name="totalBytes"/>
    </signal>
    <signal name="DiskThroughputUpdated">
      <arg type="s" name="mount"/>
      <arg type="t" name="ioBps"/>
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

export type VitalsSignalName =
	| "NetChanged"
	| "NetInterfaceAdded"
	| "NetInterfaceRemoved"
	| "DiskCapacityUpdated"
	| "DiskThroughputUpdated"
	| "DiskMountAdded"
	| "DiskMountRemoved";

export interface VitalsProxy {
	readonly CpuPercent: number;
	readonly MemUsedBytes: number;
	readonly MemTotalBytes: number;
	readonly NetInterfaces: Record<string, NetStats>;
	readonly DiskCapacity: Record<string, DiskCapacityStats>;
	readonly DiskThroughput: Record<string, number>;
	readonly DiskLabels: Record<string, string>;
	readonly DiskDisplay: string;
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
