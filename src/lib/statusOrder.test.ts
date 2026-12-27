import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeviceManager } from "./deviceManager";
import { V1VacuumFeatures } from "./features/vacuum/v1VacuumFeatures";
import { local_api } from "./localApi";
import { mqtt_api } from "./mqttApi";
import { requestsHandler } from "./requestsHandler";

const DUID = "robot";
const STATE = `Devices.${DUID}.deviceStatus.state`;
const BATTERY = `Devices.${DUID}.deviceStatus.battery`;
const CHARGING = 8;
const CLEANING = 18;
const PAUSED = 10;

class TestVacuum extends V1VacuumFeatures {
	public async detectAndApplyRuntimeFeatures(): Promise<boolean> {
		return false;
	}
}

function setup(initialTransport: "TCP" | "MQTT", model = "roborock.vacuum.a159", pv: string | null = "1.0") {
	let transport = initialTransport;
	const states = new Map<string, unknown>();
	const reads: Array<() => void> = [];
	let holdReads = false;
	const adapter: any = {
		instance: 0,
		config: { updateInterval: 60 },
		pendingRequests: new Map(),
		b01MapResponseQueue: new Map(),
		getDeviceProtocolVersion: async () => "1.0",
		getB01Variant: async () => undefined,
		getStateAsync: async (id: string) => (states.has(id) ? { val: states.get(id) } : null),
		// Like js-controller: reads first and only writes a different value.
		setStateChanged: async (id: string, state: { val: unknown }) => {
			const current = states.get(id);
			if (holdReads && id === STATE) await new Promise<void>(resolve => reads.push(resolve));
			if (current !== state.val) states.set(id, state.val);
		},
		http_api: { getRobotModel: () => model, getDevices: () => [{ duid: DUID, online: true }], updateHomeData: async () => {} },
		updateDeviceInfo: async () => {},
		translationManager: { get: (key: string) => key },
		rLog: vi.fn(),
		catchError: vi.fn(),
		errorMessage: String,
		setTimeout, clearTimeout,
		setInterval: (callback: () => void, ms: number) => setInterval(callback, ms),
		clearInterval,
	};
	adapter.mqtt_api = new mqtt_api(adapter);
	adapter.local_api = new local_api(adapter);
	adapter.requestsHandler = new requestsHandler(adapter);
	vi.spyOn(adapter.mqtt_api, "isConnected").mockReturnValue(true);
	vi.spyOn(adapter.mqtt_api, "sendMessage").mockResolvedValue(undefined);
	vi.spyOn(adapter.local_api, "isConnected").mockImplementation(() => transport === "TCP");
	vi.spyOn(adapter.local_api, "sendMessage").mockReturnValue(true);
	vi.spyOn(adapter.requestsHandler.messageParser, "buildPayload").mockResolvedValue("{}");
	vi.spyOn(adapter.requestsHandler.messageParser, "buildRoborockMessage").mockResolvedValue(Buffer.from("frame"));

	const vacuum = new TestVacuum({ adapter, advertisedPv: pv ?? undefined, config: {}, http_api: adapter.http_api, ensureState: async () => {}, setFolderNotExistsAsync: async () => {} } as never, DUID, model);
	vi.spyOn(vacuum, "updateMap").mockResolvedValue(undefined);
	const manager = new DeviceManager(adapter);
	vi.spyOn(manager, "updateHomeDataDeviceStatus").mockResolvedValue(undefined);
	manager.deviceFeatureHandlers.set(DUID, vacuum);
	adapter.deviceManager = manager;
	adapter.deviceFeatureHandlers = manager.deviceFeatureHandlers;

	/** Sends a get_status and returns a function that delivers its response. */
	const request = async () => {
		const known = new Set(adapter.pendingRequests.keys());
		const done = vacuum.updateStatus();
		await vi.advanceTimersByTimeAsync(0);
		const id = [...adapter.pendingRequests.keys()].find(key => !known.has(key));
		return async (seq: number, status: Record<string, unknown>, wait = true) => {
			const dps = { "102": JSON.stringify({ id, result: [status] }) };
			if (transport === "TCP") {
				adapter.local_api.resolveLocalProtocol4Payload(DUID, "1.0", 4, { t: 1, dps }, { seq });
			} else {
				await adapter.mqtt_api.handleDecodedMessage(DUID, { version: "1.0", protocol: 102, seq, timestamp: 1, payload: Buffer.from(JSON.stringify({ t: 1, dps })) });
			}
			if (wait) await done;
		};
	};
	const push = (seq: number, state: number) => adapter.mqtt_api.handleDecodedMessage(DUID, {
		version: "1.0", protocol: 102, seq, timestamp: 1, payload: Buffer.from(JSON.stringify({ t: 1, dps: { "121": state } })),
	});
	return {
		adapter, vacuum, manager, states, request, push,
		checkRequested: () => vacuum.needsStatusCheck(),
		pollRequested: () => (manager as any).requestedPolls.has(DUID),
		reconnect: (next: "TCP" | "MQTT") => {
			transport = next;
		},
		holdStateReads: () => {
			holdReads = true;
		},
		releaseStateReads: async () => {
			holdReads = false;
			for (const resume of reads.splice(0).reverse()) {
				resume();
				await vi.advanceTimersByTimeAsync(0);
			}
		},
	};
}

describe.each(["TCP", "MQTT"] as const)("order of pushed states and %s responses", transport => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => {
		vi.clearAllTimers();
		vi.useRealTimers();
	});

	it("keeps classic updates for pv 1.0 with L01 pushes, msg_seq and no feature 141", async () => {
		const { adapter, states, request, vacuum } = setup(transport, "roborock.vacuum.a147", "1.0");
		const rpc = vi.spyOn(adapter.requestsHandler, "sendRequest").mockResolvedValueOnce([{ new_feature_info_str: "0" }]);
		await vacuum.statusSync?.tick(0);
		await vacuum.statusSync?.tick(180000);
		expect(rpc).toHaveBeenCalledTimes(1);
		expect(rpc.mock.calls[0][1]).toBe("app_get_init_status");
		rpc.mockRestore();
		await (await request())(10, { state: CHARGING, battery: 95, msg_seq: 31 });
		await adapter.mqtt_api.handleDecodedMessage(DUID, {
			version: "L01", protocol: 102, seq: 11, payload: Buffer.from(JSON.stringify({ dps: { 121: CLEANING } })),
		});
		expect(states.get(STATE)).toBe(CLEANING);
	});

	it("handles L01 and rejects a stale 142 after a newer poll", async () => {
		const { adapter, states, request, vacuum } = setup(transport, "roborock.vacuum.a147", "L01");
		const rpc = vi.spyOn(adapter.requestsHandler, "sendRequest")
			.mockResolvedValueOnce([{ new_feature_info_str: (1n << 141n).toString(16) }]).mockResolvedValueOnce(["ok"]);
		await vacuum.statusSync?.tick(0);
		expect(rpc).toHaveBeenCalledTimes(2);
		rpc.mockRestore();
		const message = (seq: number, dps: object) => adapter.mqtt_api.handleDecodedMessage(DUID, {
			version: "L01", protocol: 102, seq, payload: Buffer.from(JSON.stringify({ dps })),
		});
		await message(10, { 121: CLEANING });
		expect(states.get(STATE)).toBe(CLEANING);
		await (await request())(11, { state: CLEANING, battery: 95, msg_seq: 31 });
		await message(12, { 142: { get_status: { msg_id: 1, msg_seq: 32, battery: 94 }, map_diff: {} } });
		expect(states.get(BATTERY)).toBe(94);
		await (await request())(13, { state: CHARGING, battery: 96, msg_seq: 34 });
		await (await request())(14, { state: PAUSED, battery: 88, msg_seq: 32 });
		await message(15, { 142: { get_status: { msg_id: 2, msg_seq: 33, battery: 93, state: PAUSED } } });
		expect(states.get(STATE)).toBe(CHARGING);
		expect(states.get(BATTERY)).toBe(96);
		expect([...states.keys()].some(k => k.endsWith(".map_diff") || k.endsWith(".msg_id"))).toBe(false);
	});

	it("does not advance frame marks for polls with stale msg_seq", async () => {
		const { adapter, states, request, vacuum } = setup(transport);
		const rpc = vi.spyOn(adapter.requestsHandler, "sendRequest")
			.mockResolvedValueOnce([{ new_feature_info_str: (1n << 141n).toString(16) }]).mockResolvedValueOnce(["ok"]);
		await vacuum.statusSync?.tick(0);
		rpc.mockRestore();
		await (await request())(10, { state: CHARGING, battery: 95, msg_seq: 34 });
		await (await request())(12, { state: PAUSED, battery: 90, msg_seq: 32 });
		await vacuum.receiveStatusReport({ get_status: { msg_id: 1, msg_seq: 35, state: CLEANING, battery: 94 } }, { seq: 11 });
		expect(states.get(STATE)).toBe(CLEANING);
		expect(states.get(BATTERY)).toBe(94);
	});

	it("keeps the last report across MQTT disconnect while a poll is in flight", async () => {
		const { adapter, manager, states, request, vacuum } = setup(transport);
		const rpc = vi.spyOn(adapter.requestsHandler, "sendRequest")
			.mockResolvedValueOnce([{ new_feature_info_str: (1n << 141n).toString(16) }]).mockResolvedValueOnce(["ok"]);
		await vacuum.statusSync?.tick(0);
		rpc.mockRestore();
		await (await request())(9, { state: CHARGING, battery: 95, msg_seq: 31 });
		const reply = await request();
		await vacuum.receiveStatusReport({ get_status: { msg_id: 1, msg_seq: 35, state: CLEANING, battery: 94 } }, { seq: 10 });
		manager.resetStatusSync();
		await reply(11, { state: PAUSED, battery: 90, msg_seq: 32 });
		expect(states.get(STATE)).toBe(CLEANING);
		expect(states.get(BATTERY)).toBe(94);
		await (await request())(1, { state: CHARGING, battery: 98, msg_seq: 1 });
		expect(states.get(STATE)).toBe(CHARGING);
		expect(states.get(BATTERY)).toBe(98);
	});

	it("writes a pushed state at once and requests one poll", async () => {
		const { states, request, push, pollRequested } = setup(transport);
		await (await request())(10, { state: CHARGING, battery: 90 });
		await push(11, CLEANING);
		expect(states.get(STATE)).toBe(CLEANING);
		expect(pollRequested()).toBe(true);
	});

	it("ignores a duplicate push without a poll", async () => {
		const { states, push, pollRequested, checkRequested } = setup(transport);
		await push(10, CHARGING);
		await push(10, CLEANING);
		expect(states.get(STATE)).toBe(CHARGING);
		expect(pollRequested()).toBe(true); // for the first one
		expect(checkRequested()).toBe(false);
	});

	it("does not write a late push, but checks it", async () => {
		const { states, request, push, checkRequested } = setup(transport);
		await (await request())(10, { state: CHARGING, battery: 90 });
		await push(9, CLEANING);
		expect(states.get(STATE)).toBe(CHARGING);
		expect(checkRequested()).toBe(true);
		await (await request())(11, { state: CHARGING, battery: 90 });
		expect(states.get(STATE)).toBe(CHARGING);
		expect(checkRequested()).toBe(false);
	});

	it("keeps a newer push when an older response arrives late, but takes its other fields", async () => {
		const { states, request, push } = setup(transport);
		await (await request())(10, { state: CHARGING, battery: 90 });
		const respond = await request();
		await push(12, CLEANING);
		await respond(11, { state: CHARGING, battery: 89 });
		expect(states.get(STATE)).toBe(CLEANING);
		expect(states.get(BATTERY)).toBe(89);
	});

	it("ignores late map storage and cloud migration data", async () => {
		const { vacuum, request } = setup(transport);
		const setStorage = vi.fn();
		const observe = vi.fn();
		Object.assign(vacuum, { mapHistory: { setStorage }, cloudBackups: { observe } });
		const first = await request();
		const second = await request();
		await second(12, { state: CLEANING, lab_status: 1, back_up_migration: 2 });
		await first(11, { state: CHARGING, lab_status: 0, back_up_migration: 1 });
		expect(setStorage.mock.calls).toEqual([[true]]);
		expect(observe.mock.calls).toEqual([[2]]);
	});

	it("ignores an older response completely if a newer one was processed", async () => {
		const { states, request } = setup(transport);
		await (await request())(10, { state: CHARGING, battery: 90 });
		const first = await request();
		const second = await request();
		await second(12, { state: CLEANING, battery: 88 });
		await first(11, { state: CHARGING, battery: 89 });
		expect(states.get(STATE)).toBe(CLEANING);
		expect(states.get(BATTERY)).toBe(88);
	});

	it("does not let a slow write of an older state overwrite a newer push", async () => {
		const { states, request, push, holdStateReads, releaseStateReads } = setup(transport);
		await (await request())(10, { state: CHARGING, battery: 90 });
		const respond = await request();
		holdStateReads();
		await respond(11, { state: CLEANING, battery: 89 }, false);
		await vi.advanceTimersByTimeAsync(0);
		const pushed = push(12, CHARGING); // same value as before the slow write
		await vi.advanceTimersByTimeAsync(0);
		await releaseStateReads();
		await pushed;
		expect(states.get(STATE)).toBe(CHARGING);
	});

	it("ignores an older response while several newer pushes arrive", async () => {
		const { states, request, push, checkRequested } = setup(transport);
		await (await request())(10, { state: CHARGING, battery: 90 });
		const respond = await request();
		await push(12, CLEANING);
		await push(13, PAUSED);
		await respond(11, { state: CHARGING, battery: 89 });
		expect(states.get(STATE)).toBe(PAUSED);
		expect(checkRequested()).toBe(false);
	});

	it("follows a robot reboot with the response after the first push", async () => {
		const { states, request, push, checkRequested } = setup(transport);
		await (await request())(17000, { state: CLEANING, battery: 90 });
		await push(1, CHARGING);
		expect(states.get(STATE)).toBe(CLEANING);
		expect(checkRequested()).toBe(true);
		await (await request())(2, { state: CHARGING, battery: 91 });
		expect(states.get(STATE)).toBe(CHARGING);
		expect(states.get(BATTERY)).toBe(91);
		expect(checkRequested()).toBe(false);
		await push(3, PAUSED);
		expect(states.get(STATE)).toBe(PAUSED);
	});

	it("keeps the order of concurrent requests after a robot reboot", async () => {
		const { states, request } = setup(transport);
		await (await request())(17000, { state: CLEANING, battery: 90 });
		const first = await request();
		const second = await request();
		await second(6, { state: CHARGING, battery: 92 });
		await first(5, { state: PAUSED, battery: 91 });
		expect(states.get(STATE)).toBe(CHARGING);
		expect(states.get(BATTERY)).toBe(92);
	});

	it("checks again if a push after a robot reboot overtakes the response", async () => {
		const { states, request, push, checkRequested } = setup(transport);
		await (await request())(17000, { state: CLEANING, battery: 90 });
		const respond = await request();
		await push(7, PAUSED);
		await respond(6, { state: CHARGING, battery: 91 });
		expect(states.get(STATE)).toBe(CHARGING);
		expect(checkRequested()).toBe(true);
		await (await request())(8, { state: PAUSED, battery: 91 });
		expect(states.get(STATE)).toBe(PAUSED);
		expect(checkRequested()).toBe(false);
	});

	it("corrects a late frame from before a robot reboot with the next response", async () => {
		const { states, request, push, pollRequested } = setup(transport);
		await (await request())(17000, { state: CLEANING, battery: 90 });
		await (await request())(5, { state: CHARGING, battery: 91 });
		await push(17001, PAUSED);
		expect(pollRequested()).toBe(true);
		await (await request())(6, { state: CHARGING, battery: 92 });
		expect(states.get(STATE)).toBe(CHARGING);
		expect(states.get(BATTERY)).toBe(92);
		await push(7, CLEANING);
		expect(states.get(STATE)).toBe(CLEANING);
	});

	it("keeps the order across a reconnect over the other transport", async () => {
		const { states, request, push, reconnect, checkRequested } = setup(transport);
		await (await request())(10, { state: CHARGING, battery: 90 });
		await push(12, CLEANING);
		reconnect(transport === "TCP" ? "MQTT" : "TCP");
		await push(11, CHARGING);
		expect(states.get(STATE)).toBe(CLEANING);
		await (await request())(13, { state: PAUSED, battery: 89 });
		expect(states.get(STATE)).toBe(PAUSED);
		expect(states.get(BATTERY)).toBe(89);
		expect(checkRequested()).toBe(false);
	});

	it("does not repeat a failed check at once", async () => {
		const { adapter, vacuum, request, push, checkRequested } = setup(transport);
		await (await request())(17000, { state: CLEANING, battery: 90 });
		await push(1, CHARGING);
		vi.spyOn(adapter.requestsHandler, "sendRequest").mockImplementation(async (...args: any[]) => {
			args[3].observer.onSend();
			throw new Error("timeout");
		});
		await expect(vacuum.updateStatus()).rejects.toThrow("timeout");
		expect(checkRequested()).toBe(false);
	});

	it("follows the uint32 wrap", async () => {
		const { states, request, push } = setup(transport);
		await (await request())(0xffffffff, { state: CHARGING, battery: 90 });
		await push(0, CLEANING);
		expect(states.get(STATE)).toBe(CLEANING);
		await push(0xffffffff, CHARGING);
		expect(states.get(STATE)).toBe(CLEANING);
	});

	it("uses advertised pv 1.0 regardless of model", async () => {
		const { adapter, states, push } = setup(transport, "roborock.vacuum.a147");
		const getDevices = vi.spyOn(adapter.http_api, "getDevices");
		await push(11, CLEANING);
		expect(getDevices).not.toHaveBeenCalled();
		expect(states.get(STATE)).toBe(CLEANING);
	});

	it("rechecks a high reply sent against a previous epoch without writing it", async () => {
		const { states, request, checkRequested } = setup(transport);
		await (await request())(17000, { state: CLEANING, battery: 90 });
		const late = await request();
		await (await request())(6, { state: CHARGING, battery: 92 });
		await late(17001, { state: PAUSED, battery: 91 });
		expect(states.get(STATE)).toBe(CHARGING);
		expect(states.get(BATTERY)).toBe(92);
		expect(checkRequested()).toBe(true);
		await (await request())(8, { state: CLEANING, battery: 93 });
		expect(checkRequested()).toBe(false);
		expect(states.get(STATE)).toBe(CLEANING);
	});

	it("only polls if the advertised pv is missing", async () => {
		const { states, request, push, pollRequested } = setup(transport, "roborock.vacuum.a159", null);
		await (await request())(10, { state: CHARGING, battery: 90 });
		await push(11, CLEANING);
		expect(states.get(STATE)).toBe(CHARGING);
		expect(pollRequested()).toBe(true);
		await (await request())(1, { state: CLEANING, battery: 89 });
		expect(states.get(STATE)).toBe(CLEANING);
	});
});

describe("poll after pushes", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it("combines several pushes into one poll", async () => {
		const { vacuum, manager, push } = setup("TCP");
		const updateStatus = vi.spyOn(vacuum, "updateStatus").mockResolvedValue(undefined);
		vi.spyOn(vacuum, "updateCleanSummary").mockResolvedValue(undefined);
		manager.startPolling();
		await vi.advanceTimersByTimeAsync(5000);
		updateStatus.mockClear();
		await push(10, 3);
		await push(11, PAUSED);
		await push(12, 100);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(updateStatus).toHaveBeenCalledTimes(1);
		manager.stopPolling();
	});

	it("combines several checks into one poll", async () => {
		const { adapter, vacuum, manager, request, push } = setup("TCP");
		const discovery = vi.spyOn(adapter.requestsHandler, "sendRequest").mockResolvedValueOnce([{ new_feature_info_str: "0" }]);
		await vacuum.statusSync?.tick(0);
		discovery.mockRestore();
		vi.spyOn(vacuum, "updateCleanSummary").mockResolvedValue(undefined);
		await (await request())(17000, { state: CHARGING, battery: 90 });
		const updateStatus = vi.spyOn(vacuum, "updateStatus").mockResolvedValue(undefined);
		manager.startPolling();
		await vi.advanceTimersByTimeAsync(5000);
		updateStatus.mockRestore();
		const sendRequest = vi.spyOn((vacuum as any).deps.adapter.requestsHandler, "sendRequest").mockImplementation(async (...args: any[]) => {
			args[3].observer.onSend();
			await new Promise(resolve => setTimeout(resolve, 1500));
			args[3].observer.onResponse({ seq: 5 });
			return [{ state: CHARGING, battery: 91 }];
		});
		await push(1, CHARGING);
		await push(2, CHARGING);
		await vi.advanceTimersByTimeAsync(1200);
		await push(3, CHARGING); // while the check is on its way
		await vi.advanceTimersByTimeAsync(10_000);
		expect(sendRequest).toHaveBeenCalledTimes(1);
		manager.stopPolling();
	});
});
