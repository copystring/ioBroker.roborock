import axios from "axios";
import { describe, expect, it, vi } from "vitest";

vi.mock("@iobroker/adapter-core", () => ({ Adapter: class MockAdapter {} }));
vi.mock("go2rtc-static", () => ({ default: "" }));

async function fixture(existingChild: string) {
	const { Roborock } = await import("../main.js");
	const objects = new Map<string, { type: string; common: { name: string } }>();
	const existing = { type: "state", common: { name: "Custom" } };
	objects.set(existingChild, existing);
	const adapter = Object.assign(Object.create(Roborock.prototype), {
		translations: {},
		getObjectAsync: async (id: string) => objects.get(id),
		setObjectNotExistsAsync: vi.fn(async (id: string, obj: typeof existing) => {
			if (!objects.has(id)) objects.set(id, obj);
		}),
		ensureState: vi.fn(async (id: string) => {
			const parent = id.slice(0, id.lastIndexOf("."));
			expect(objects.get(parent)?.type, parent).toBe(parent === "info.udpDiscovery" ? "channel" : "folder");
		}),
		setStateChanged: vi.fn(),
		deviceManager: { getRawDeviceStatusCommon: () => ({}), updateZeoOneStatus: vi.fn() },
	});
	return { adapter, objects, existing };
}

describe("missing parent objects (#1545)", () => {
	it("repairs deviceInfo before writing the existing online state", async () => {
		const id = "Devices.robot.deviceInfo.online";
		const { adapter, objects, existing } = await fixture(id);
		await adapter.updateDeviceInfo("robot", [{ duid: "robot", online: true }]);
		expect(adapter.setStateChanged).toHaveBeenCalledWith(id, { val: true, ack: true });
		expect(objects.get(id)).toBe(existing);
	});

	it("creates deviceStatus once for scalar A01 data without HomeData", async () => {
		const id = "Devices.wet.deviceStatus.201";
		const { adapter } = await fixture(id);
		await adapter.processA01("wet", { dps: { 201: 1, 202: 2 } });
		expect(adapter.setObjectNotExistsAsync).toHaveBeenCalledTimes(1);
		expect(adapter.setStateChanged).toHaveBeenCalledWith(id, { val: 1, ack: true });
	});

	it("keeps nested A01 data separate without creating an empty deviceStatus", async () => {
		const { adapter, objects } = await fixture("Devices.wet.203.level");
		await adapter.processA01("wet", { dps: { 203: { level: 2 } } });
		expect(objects.has("Devices.wet.deviceStatus")).toBe(false);
		expect(adapter.setStateChanged).toHaveBeenCalledWith("Devices.wet.203.level", { val: 2, ack: true });
	});

	it("uses translated defaults and does not rename existing programs", async () => {
		const { adapter, objects } = await fixture("Devices.robot.deviceInfo.online");
		adapter.translations.deviceInfo = "Geräteinfos";
		await adapter.setFolderNotExistsAsync("Devices.robot.deviceInfo");
		expect(objects.get("Devices.robot.deviceInfo")?.common.name).toBe("Geräteinfos");
		const path = "Devices.robot.programs.1";
		await adapter.setFolderNotExistsAsync(path, "Kitchen");
		await adapter.setFolderNotExistsAsync(path, "New default");
		expect(objects.get(path)?.common.name).toBe("Kitchen");
	});

	it("creates the firmware folder before writing update states", async () => {
		const id = "Devices.robot.updateStatus.available";
		const { adapter, objects } = await fixture(id);
		adapter.local_api = { isLocalDevice: () => true };
		adapter.http_api = { getFirmwareStates: async () => ({ data: { result: { available: true } } }) };
		adapter.rLog = vi.fn();
		await adapter.checkForNewFirmware("robot");
		expect(objects.get("Devices.robot.updateStatus")?.type).toBe("folder");
		expect(adapter.setStateChanged).toHaveBeenCalledWith(id, { val: true, ack: true });
	});

	it("creates both product folders before storing an image", async () => {
		const { http_api } = await import("./httpApi.js");
		const { adapter, objects } = await fixture("unrelated");
		adapter.config = { downloadRoborockImages: true };
		adapter.setState = vi.fn();
		const get = vi.spyOn(axios, "get").mockResolvedValue({ status: 200, data: Buffer.from("image") });
		try {
			const productList = [{ model: "test.model", picurl: "https://example.invalid/image" }];
			const api = Object.assign(Object.create(http_api.prototype), {
				adapter, ensureProductInfo: vi.fn(), productInfo: { data: { categoryDetailList: [{ productList }] } },
			});
			await api.downloadProductImages();
			expect(objects.get("Products")?.type).toBe("folder");
			expect(objects.get("Products.test_model")?.type).toBe("folder");
			expect(objects.get("Products.test_model.image")?.type).toBe("state");
			expect(adapter.setObjectNotExistsAsync.mock.calls.map(([id]: [string]) => id)).toEqual([
				"Products", "Products.test_model", "Products.test_model.image",
			]);
		} finally {
			get.mockRestore();
		}
	});

	it("repairs the UDP channel before its four states and preserves a custom name on restart", async () => {
		const { adapter, objects } = await fixture("info.udpDiscovery.role");
		const { local_api } = await import("./localApi.js");
		const start = () => Object.assign(Object.create(local_api.prototype), { adapter }).ensureUdpDiscoveryStateObjects();
		await start();
		expect(adapter.ensureState).toHaveBeenCalledTimes(4);
		const channel = objects.get("info.udpDiscovery")!;
		channel.common.name = "Custom";
		await start();
		expect(objects.get("info.udpDiscovery")?.common.name).toBe("Custom");
	});
});
