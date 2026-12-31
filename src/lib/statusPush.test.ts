import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeviceManager } from "./deviceManager";
import { mqtt_api } from "./mqttApi";

const DUID = "duid-v1";
const CHARGING = 8;
const CLEANING = 5;

describe("state pushed by a V1 device", () => {
	let state: number;
	let online: boolean;
	let adapter: any;
	let updateStatus: ReturnType<typeof vi.fn>;
	let api: mqtt_api;

	const push = (dps: Record<string, unknown>, version = "1.0") =>
		api.handleDecodedMessage(DUID, { version, protocol: 102, payload: Buffer.from(JSON.stringify({ t: 1, dps })) });

	beforeEach(async () => {
		vi.useFakeTimers();
		state = CHARGING;
		online = true;
		updateStatus = vi.fn().mockResolvedValue(undefined);
		adapter = {
			config: { updateInterval: 60 },
			pendingRequests: new Map(),
			requestsHandler: { isRequestRecentlyFinished: vi.fn(() => false) },
			http_api: {
				updateHomeData: vi.fn().mockResolvedValue(undefined),
				getDevices: () => [{ duid: DUID, online }],
			},
			updateDeviceInfo: vi.fn().mockResolvedValue(undefined),
			getB01Variant: vi.fn().mockResolvedValue(undefined),
			getDeviceProtocolVersion: vi.fn().mockResolvedValue("1.0"),
			getStateAsync: vi.fn(async (id: string) => (id.endsWith(".state") ? { val: state } : null)),
			rLog: vi.fn(),
			catchError: vi.fn(),
			setInterval: (callback: () => void, ms: number) => setInterval(callback, ms),
			clearInterval: (timer: NodeJS.Timeout) => clearInterval(timer),
		};
		const manager = new DeviceManager(adapter);
		vi.spyOn(manager as any, "updateHomeDataDeviceStatus").mockResolvedValue(undefined);
		manager.deviceFeatureHandlers.set(DUID, {
			updateStatus,
			updateMap: vi.fn().mockResolvedValue(undefined),
			updateCleanSummary: vi.fn().mockResolvedValue(undefined),
		} as any);
		adapter.deviceManager = manager;
		adapter.deviceFeatureHandlers = manager.deviceFeatureHandlers;
		api = new mqtt_api(adapter);

		manager.startPolling();
		await vi.advanceTimersByTimeAsync(5000); // first slow tick is done, the robot is charging
		updateStatus.mockClear();
	});

	afterEach(() => {
		adapter.deviceManager.stopPolling();
		vi.useRealTimers();
	});

	it("polls at once and then stays in the fast mode", async () => {
		state = CLEANING;
		await push({ "121": CLEANING });
		await vi.advanceTimersByTimeAsync(1000);
		expect(updateStatus).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(10_000);
		expect(updateStatus.mock.calls.length).toBeGreaterThanOrEqual(5);
	});

	it("polls only once if the device is still parked", async () => {
		await push({ "121": 100 });
		await vi.advanceTimersByTimeAsync(10_000);
		expect(updateStatus).toHaveBeenCalledTimes(1);
	});

	it("polls at once after a robot reboot, although the cloud data still says offline", async () => {
		online = false;
		await vi.advanceTimersByTimeAsync(10_000);
		expect(updateStatus).not.toHaveBeenCalled();

		await push({ "121": 6 });
		await vi.advanceTimersByTimeAsync(1000);
		expect(updateStatus).toHaveBeenCalledTimes(1);
	});

	it("polls at once after a failed poll if the device reports again", async () => {
		updateStatus.mockRejectedValueOnce(new Error("timeout"));
		await push({ "121": 100 });
		await vi.advanceTimersByTimeAsync(5000);
		expect(updateStatus).toHaveBeenCalledTimes(1);

		await push({ "121": 100 });
		await vi.advanceTimersByTimeAsync(1000);
		expect(updateStatus).toHaveBeenCalledTimes(2);
	});

	it("does not poll for a known state, other values or other protocols", async () => {
		await push({ "121": CHARGING });
		await push({ "122": 99 });
		await push({ "121": CLEANING }, "B01");
		await vi.advanceTimersByTimeAsync(10_000);
		expect(updateStatus).not.toHaveBeenCalled();
	});
});
