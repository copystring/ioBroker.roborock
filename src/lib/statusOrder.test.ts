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

function setup(initialTransport: "TCP" | "MQTT", model = "roborock.vacuum.a159") {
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

	const vacuum = new TestVacuum({ adapter, config: {}, http_api: adapter.http_api, ensureState: async () => {}, ensureFolder: async () => {} } as never, DUID, model);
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

	it("only polls after a push on a model whose counter was not tested", async () => {
		const { states, request, push, pollRequested } = setup(transport, "roborock.vacuum.a70");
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
		const { vacuum, manager, request, push } = setup("TCP");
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
