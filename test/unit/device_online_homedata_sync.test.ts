import { describe, expect, it, vi } from "vitest";
import { DeviceManager } from "../../src/lib/deviceManager";

describe("device online state sync from HomeData", () => {
	it("writes HomeData battery but not stale Q7 consumables on slow ticks before skipping polling", async () => {
		let tick: (() => Promise<void>) | undefined;

		const handler = {
			b01Variant: "Q7",
			updateStatus: vi.fn().mockResolvedValue(undefined),
			updateMap: vi.fn().mockResolvedValue(undefined),
			updateCleanSummary: vi.fn().mockResolvedValue(undefined),
			getCommonConsumable: vi.fn((id: string) => ({ type: "number", unit: "%", name: id })),
			getCommonDeviceStates: vi.fn((id: string) => ({ type: "number", unit: "%", name: id })),
		};

		const devices = [{
			duid: "duid-1",
			online: false,
			deviceStatus: {
				"122": 100,
				"125": 98,
				"126": 4294967249,
				"127": 97,
			},
		}];

		const adapter = {
			config: { updateInterval: 5 },
			rLog: vi.fn(),
			http_api: {
				updateHomeData: vi.fn().mockResolvedValue(undefined),
				getDevices: () => devices,
			},
			updateDeviceInfo: vi.fn().mockResolvedValue(undefined),
			getDeviceProtocolVersion: vi.fn().mockResolvedValue("B01"),
			catchError: vi.fn(),
			ensureState: vi.fn().mockResolvedValue(undefined),
			setFolderNotExistsAsync: vi.fn().mockResolvedValue(undefined),
			setStateChanged: vi.fn().mockResolvedValue(undefined),
			setInterval: vi.fn((callback: () => Promise<void>) => {
				tick = callback;
				return 1 as any;
			}),
			clearInterval: vi.fn(),
			getStateAsync: vi.fn().mockResolvedValue({ val: 0 }),
		};

		const manager = new DeviceManager(adapter as any);
		manager.deviceFeatureHandlers.set("duid-1", handler as any);
		manager.startPolling();

		expect(tick).toBeDefined();

		await tick!();

		expect(adapter.http_api.updateHomeData).toHaveBeenCalledTimes(1);
		expect(adapter.updateDeviceInfo).toHaveBeenCalledWith("duid-1", devices);
		expect(adapter.setFolderNotExistsAsync).toHaveBeenCalledWith("Devices.duid-1.deviceStatus");
		expect(adapter.setStateChanged).toHaveBeenCalledWith("Devices.duid-1.deviceStatus.122", { val: 100, ack: true });
		expect(adapter.setStateChanged).toHaveBeenCalledWith("Devices.duid-1.deviceStatus.125", { val: 98, ack: true });
		expect(adapter.setStateChanged).toHaveBeenCalledWith("Devices.duid-1.deviceStatus.battery", { val: 100, ack: true });
		expect(adapter.setStateChanged).not.toHaveBeenCalledWith("Devices.duid-1.consumables.side_brush_life", expect.anything());
		expect(adapter.setStateChanged).not.toHaveBeenCalledWith("Devices.duid-1.consumables.filter_life", expect.anything());
		expect(adapter.setStateChanged).not.toHaveBeenCalledWith("Devices.duid-1.consumables.main_brush_life", expect.anything());
		expect(adapter.setStateChanged).toHaveBeenCalledTimes(5);
		expect(handler.updateStatus).not.toHaveBeenCalled();
	});

	it("preserves every scalar HomeData status field while keeping validated aliases", async () => {
		const handler = {
			b01Variant: "Q10",
			getCommonConsumable: vi.fn((id: string) => ({ type: "number", unit: "%", name: id })),
			getCommonDeviceStates: vi.fn((id: string) => ({ type: "number", unit: "%", name: id })),
		};
		const devices = [{
			duid: "duid-1",
			online: true,
			deviceStatus: {
				"200": 1,
				"222": 936449,
				"10005": "{\\\"ssid\\\":\\\"MagicSignal\\\"}",
				"122": 101,
				"125": 91,
				nested: { ignored: true },
			},
		}];

		const adapter = {
			config: { updateInterval: 5 },
			http_api: {
				getDevices: () => devices,
			},
			ensureState: vi.fn().mockResolvedValue(undefined),
			setFolderNotExistsAsync: vi.fn().mockResolvedValue(undefined),
			setStateChanged: vi.fn().mockResolvedValue(undefined),
		};

		const manager = new DeviceManager(adapter as any);
		manager.deviceFeatureHandlers.set("duid-1", handler as any);

		await manager.updateHomeDataDeviceStatus("duid-1");

		expect(adapter.setFolderNotExistsAsync).toHaveBeenCalledWith("Devices.duid-1.deviceStatus");
		expect(adapter.ensureState).toHaveBeenCalledWith("Devices.duid-1.deviceStatus.200", expect.objectContaining({ type: "number" }));
		expect(adapter.ensureState).toHaveBeenCalledWith("Devices.duid-1.deviceStatus.10005", expect.objectContaining({ type: "string" }));
		expect(adapter.setStateChanged).toHaveBeenCalledWith("Devices.duid-1.deviceStatus.200", { val: 1, ack: true });
		expect(adapter.setStateChanged).toHaveBeenCalledWith("Devices.duid-1.deviceStatus.222", { val: 936449, ack: true });
		expect(adapter.setStateChanged).toHaveBeenCalledWith("Devices.duid-1.deviceStatus.10005", { val: "{\\\"ssid\\\":\\\"MagicSignal\\\"}", ack: true });
		expect(adapter.setStateChanged).toHaveBeenCalledWith("Devices.duid-1.consumables.main_brush_life", { val: 91, ack: true });
		expect(adapter.setStateChanged).not.toHaveBeenCalledWith("Devices.duid-1.deviceStatus.nested", expect.anything());
	});

	it("decodes Zeo One custom-program DP 222 without replacing its raw HomeData value", async () => {
		const handler = {
			getCommonConsumable: vi.fn(),
			getCommonDeviceStates: vi.fn(),
		};
		const devices = [{
			duid: "zeo-one",
			online: true,
			deviceStatus: {
				"203": 4,
				"204": 2,
				"205": 23,
				"206": 1,
				"207": 3,
				"209": 6,
				"217": 90,
				"218": 47,
				"232": 1,
				"222": 994818,
				"239": 75,
			},
		}];
		const adapter = {
			language: "de",
			http_api: {
				getDevices: () => devices,
				getRobotModel: vi.fn().mockReturnValue("roborock.wm.a102"),
			},
			ensureState: vi.fn().mockResolvedValue(undefined),
			setFolderNotExistsAsync: vi.fn().mockResolvedValue(undefined),
			setStateChanged: vi.fn().mockResolvedValue(undefined),
		};

		const manager = new DeviceManager(adapter as any);
		manager.deviceFeatureHandlers.set("zeo-one", handler as any);

		await manager.updateHomeDataDeviceStatus("zeo-one");

		expect(adapter.setStateChanged).toHaveBeenCalledWith("Devices.zeo-one.deviceStatus.203", { val: 4, ack: true });
		expect(adapter.setStateChanged).toHaveBeenCalledWith("Devices.zeo-one.deviceStatus.status_name", { val: "Washing", ack: true });
		expect(adapter.setStateChanged).toHaveBeenCalledWith("Devices.zeo-one.deviceStatus.mode_name", { val: "WashAndDry", ack: true });
		expect(adapter.setStateChanged).toHaveBeenCalledWith("Devices.zeo-one.deviceStatus.program_name", { val: "CottonOrLinen", ack: true });
		expect(adapter.setStateChanged).toHaveBeenCalledWith("Devices.zeo-one.deviceStatus.207", { val: 3, ack: true });
		expect(adapter.setStateChanged).toHaveBeenCalledWith("Devices.zeo-one.deviceStatus.temperature_celsius", { val: 40, ack: true });
		expect(adapter.setStateChanged).toHaveBeenCalledWith("Devices.zeo-one.deviceStatus.spin_speed_rpm", { val: 1200, ack: true });
		expect(adapter.setStateChanged).toHaveBeenCalledWith("Devices.zeo-one.deviceStatus.preset_minutes", { val: 90, ack: true });
		expect(adapter.setStateChanged).toHaveBeenCalledWith("Devices.zeo-one.deviceStatus.time_left_minutes", { val: 47, ack: true });
		expect(adapter.setStateChanged).toHaveBeenCalledWith("Devices.zeo-one.deviceStatus.remote_control_authorized", { val: true, ack: true });
		expect(adapter.setStateChanged).toHaveBeenCalledWith("Devices.zeo-one.deviceStatus.222", { val: 994818, ack: true });
		expect(adapter.ensureState).toHaveBeenCalledWith(
			"Devices.zeo-one.deviceStatus.custom_program.temperature",
			expect.objectContaining({ name: expect.objectContaining({ en: "Wash Temp", de: "Waschtemperatur" }), type: "number", unit: "°C" }),
		);
		expect(adapter.setStateChanged).toHaveBeenCalledWith("Devices.zeo-one.deviceStatus.custom_program.program", { val: 2, ack: true });
		expect(adapter.setStateChanged).toHaveBeenCalledWith("Devices.zeo-one.deviceStatus.custom_program.program_name", { val: "Schnell", ack: true });
		expect(adapter.setStateChanged).toHaveBeenCalledWith("Devices.zeo-one.deviceStatus.custom_program.mode", { val: 2, ack: true });
		expect(adapter.setStateChanged).toHaveBeenCalledWith("Devices.zeo-one.deviceStatus.custom_program.temperature", { val: 40, ack: true });
		expect(adapter.setStateChanged).toHaveBeenCalledWith("Devices.zeo-one.deviceStatus.custom_program.rinse_cycles", { val: 1, ack: true });
		expect(adapter.setStateChanged).toHaveBeenCalledWith("Devices.zeo-one.deviceStatus.custom_program.spin_speed", { val: 1400, ack: true });
		expect(adapter.setStateChanged).toHaveBeenCalledWith("Devices.zeo-one.deviceStatus.custom_program.drying_degree", { val: 2, ack: true });
		expect(adapter.setStateChanged).toHaveBeenCalledWith("Devices.zeo-one.deviceStatus.custom_program.total_time", { val: 75, ack: true });
	});
});
