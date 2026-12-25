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

function setup(transport: "TCP" | "MQTT", model = "roborock.vacuum.a159") {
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
	vi.spyOn(adapter.local_api, "isConnected").mockReturnValue(transport === "TCP");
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
		return async (timestamp: number, seq: number, status: Record<string, unknown>, wait = true) => {
			const dps = { "102": JSON.stringify({ id, result: [status] }) };
			if (transport === "TCP") {
				adapter.local_api.resolveLocalProtocol4Payload(DUID, "1.0", 4, { t: timestamp, dps }, { seq, timestamp });
			} else {
				await adapter.mqtt_api.handleDecodedMessage(DUID, { version: "1.0", protocol: 102, seq, timestamp, payload: Buffer.from(JSON.stringify({ t: timestamp, dps })) });
			}
			if (wait) await done;
		};
	};
	const push = (timestamp: number, seq: number, state: number) => adapter.mqtt_api.handleDecodedMessage(DUID, {
		version: "1.0", protocol: 102, seq, timestamp, payload: Buffer.from(JSON.stringify({ t: timestamp, dps: { "121": state } })),
	});
	return {
		vacuum, manager, states, request, push,
		pollRequested: () => (manager as any).requestedPolls.has(DUID),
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
		await (await request())(100, 10, { state: CHARGING, battery: 90 });
		await push(101, 11, CLEANING);
		expect(states.get(STATE)).toBe(CLEANING);
		expect(pollRequested()).toBe(true);
	});

	it("ignores duplicate and older pushes without a poll", async () => {
		const { states, request, push, pollRequested } = setup(transport);
		await (await request())(100, 10, { state: CHARGING, battery: 90 });
		await push(100, 10, CLEANING);
		await push(100, 9, CLEANING);
		await push(99, 8, CLEANING);
		expect(states.get(STATE)).toBe(CHARGING);
		expect(pollRequested()).toBe(false);
	});

	it("keeps a newer push when an older response of the same second arrives late, but takes its other fields", async () => {
		const { states, request, push } = setup(transport);
		await (await request())(100, 10, { state: CHARGING, battery: 90 });
		const respond = await request();
		await push(101, 12, CLEANING);
		await respond(101, 11, { state: CHARGING, battery: 89 });
		expect(states.get(STATE)).toBe(CLEANING);
		expect(states.get(BATTERY)).toBe(89);
	});

	it("ignores an older response completely if a newer one was processed", async () => {
		const { states, request } = setup(transport);
		await (await request())(100, 10, { state: CHARGING, battery: 90 });
		const first = await request();
		const second = await request();
		await second(101, 12, { state: CLEANING, battery: 88 });
		await first(101, 11, { state: CHARGING, battery: 89 });
		expect(states.get(STATE)).toBe(CLEANING);
		expect(states.get(BATTERY)).toBe(88);
	});

	it("does not let a slow write of an older state overwrite a newer push", async () => {
		const { states, request, push, holdStateReads, releaseStateReads } = setup(transport);
		await (await request())(100, 10, { state: CHARGING, battery: 90 });
		const respond = await request();
		holdStateReads();
		await respond(101, 11, { state: CLEANING, battery: 89 }, false);
		await vi.advanceTimersByTimeAsync(0);
		const pushed = push(101, 12, CHARGING); // same value as before the slow write
		await vi.advanceTimersByTimeAsync(0);
		await releaseStateReads();
		await pushed;
		expect(states.get(STATE)).toBe(CHARGING);
	});

	it("follows a counter that restarts, also with a late frame from before", async () => {
		const { states, request, push, pollRequested } = setup(transport);
		await (await request())(100, 17000, { state: CLEANING, battery: 90 });
		await push(160, 1, CHARGING);
		expect(states.get(STATE)).toBe(CHARGING);
		await push(100, 17001, PAUSED);
		expect(states.get(STATE)).toBe(CHARGING);
		await (await request())(161, 2, { state: CLEANING, battery: 91 });
		expect(states.get(STATE)).toBe(CLEANING);
		expect(states.get(BATTERY)).toBe(91);
		expect(pollRequested()).toBe(true);
	});

	it("recovers with the next poll if the clock was reset too", async () => {
		const { states, request, push } = setup(transport);
		await (await request())(100_000, 17000, { state: CLEANING, battery: 90 });
		await push(50, 1, CHARGING);
		expect(states.get(STATE)).toBe(CLEANING);
		await (await request())(51, 2, { state: CHARGING, battery: 91 });
		expect(states.get(STATE)).toBe(CHARGING);
		expect(states.get(BATTERY)).toBe(91);
		await push(52, 3, CLEANING);
		expect(states.get(STATE)).toBe(CLEANING);
	});

	it("follows the uint32 wrap within a second", async () => {
		const { states, request, push } = setup(transport);
		await (await request())(100, 0xffffffff, { state: CHARGING, battery: 90 });
		await push(100, 0, CLEANING);
		expect(states.get(STATE)).toBe(CLEANING);
		await push(100, 0xffffffff, CHARGING);
		expect(states.get(STATE)).toBe(CLEANING);
	});

	it("only polls after a push on a model whose counter was not tested", async () => {
		const { states, request, push, pollRequested } = setup(transport, "roborock.vacuum.a70");
		await (await request())(100, 10, { state: CHARGING, battery: 90 });
		await push(101, 11, CLEANING);
		expect(states.get(STATE)).toBe(CHARGING);
		expect(pollRequested()).toBe(true);
		await (await request())(1, 1, { state: CLEANING, battery: 89 });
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
		await push(100, 10, 3);
		await push(100, 11, PAUSED);
		await push(101, 12, 100);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(updateStatus).toHaveBeenCalledTimes(1);
		manager.stopPolling();
	});
});
