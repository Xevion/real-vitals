import { describe, expect, it, vi } from "vitest";
import { connectVitalsProxy, getHistory, type HistorySample, snapshot, type VitalsProxy } from "../src/dbus.ts";
import { harness } from "./harness/gjs.ts";

/** A proxy with every property cached, which callers then break one at a time. */
function fullProxy(overrides: Partial<VitalsProxy> = {}): VitalsProxy {
	return {
		CpuPercent: 12.5,
		MemUsedBytes: 8 * 1024 ** 3,
		MemTotalBytes: 32 * 1024 ** 3,
		NetInterfaces: { wlan0: [1000, 200] },
		NetLabels: { wlan0: "Wi-Fi" },
		DiskCapacity: { "/": [50 * 1024 ** 3, 500 * 1024 ** 3] },
		DiskThroughput: { "/": 4096 },
		DiskLabels: { "/": "root" },
		DiskDisplay: "free",
		HistoryWindows: { cpu: 60 },
		g_name_owner: ":1.42",
		GetHistoryRemote: () => {},
		ReloadConfigRemote: () => {},
		connectSignal: () => 1,
		disconnectSignal: () => {},
		connect: () => 1,
		disconnect: () => {},
		...overrides,
	} as VitalsProxy;
}

describe("snapshot", () => {
	it("carries every cached property through", () => {
		const state = snapshot(fullProxy());

		expect(state.cpuPercent).toBe(12.5);
		expect(state.netInterfaces).toEqual({ wlan0: [1000, 200] });
		expect(state.historyWindows).toEqual({ cpu: 60 });
	});

	it("reads an uncached property as no news rather than as zero", () => {
		const state = snapshot(fullProxy({ CpuPercent: null, NetInterfaces: null }));

		expect(state.cpuPercent).toBeNull();
		expect(state.netInterfaces).toBeNull();
		expect(state.memUsedBytes).toBe(8 * 1024 ** 3);
	});

	it("rejects a malformed number", () => {
		const state = snapshot(fullProxy({ CpuPercent: Number.NaN }));
		expect(state.cpuPercent).toBeNull();
	});

	it("rejects a malformed map", () => {
		const state = snapshot(fullProxy({ DiskLabels: "root" as unknown as Record<string, string> }));
		expect(state.diskLabels).toBeNull();
	});

	it("keeps a genuine zero", () => {
		const state = snapshot(fullProxy({ CpuPercent: 0 }));
		expect(state.cpuPercent).toBe(0);
	});
});

describe("connectVitalsProxy", () => {
	it("resolves with the proxy the wrapper hands back", async () => {
		const pending = connectVitalsProxy();
		const request = harness.proxyRequests[0];

		expect(request?.name).toBe("org.xevion.RealVitals");
		expect(request?.path).toBe("/org/xevion/RealVitals");

		const proxy = fullProxy();
		request?.callback(proxy, null);
		await expect(pending).resolves.toBe(proxy);
	});

	it("rejects when the daemon is not there", async () => {
		const pending = connectVitalsProxy();
		harness.proxyRequests[0]?.callback(null, new Error("no such name"));

		await expect(pending).rejects.toThrow("no such name");
	});
});

describe("getHistory", () => {
	it("unwraps the sample array from the reply tuple", async () => {
		const samples: HistorySample[] = [
			[1, 2],
			[3, 4],
		];
		const proxy = fullProxy({
			GetHistoryRemote: (_category, _key, callback) => callback([samples], null),
		});

		await expect(getHistory(proxy, "cpu", "total")).resolves.toEqual(samples);
	});

	it("passes the category and key through", async () => {
		const remote = vi.fn(
			(_category: string, _key: string, callback: (result: [HistorySample[]], error: null) => void) =>
				callback([[]], null),
		);
		await getHistory(fullProxy({ GetHistoryRemote: remote }), "disk_capacity", "/mnt");

		expect(remote).toHaveBeenCalledWith("disk_capacity", "/mnt", expect.any(Function));
	});

	it("rejects on an error", async () => {
		const proxy = fullProxy({
			GetHistoryRemote: (_category, _key, callback) => callback(null, new Error("no history")),
		});

		await expect(getHistory(proxy, "cpu", "total")).rejects.toThrow("no history");
	});

	it("rejects when the reply carries no result at all", async () => {
		const proxy = fullProxy({
			GetHistoryRemote: (_category, _key, callback) => callback(null, null),
		});

		await expect(getHistory(proxy, "cpu", "total")).rejects.toThrow("GetHistory returned no result");
	});
});
