import { beforeEach, describe, expect, it, vi } from "vitest";
import { FeatureDependencies } from "../baseDeviceFeatures";
import { Feature } from "../features.enum";
import { V1VacuumFeatures } from "./v1VacuumFeatures";
import { V1MapService } from "./services/V1MapService";
import { V1CloudMapBackups } from "./services/V1CloudMapBackups";

// Mock MapManager
vi.mock("../../map/MapManager", () => {
	return {
		MapManager: class {
			processMap = vi.fn().mockResolvedValue({ mapBase64: "base64_map" });
		}
	};
});

describe("V1VacuumFeatures", () => {
	let adapterMock: any;
	let depsMock: any;
	let requestsHandlerMock: any;

	beforeEach(() => {
		requestsHandlerMock = {
			sendRequest: vi.fn().mockResolvedValue({}),
			command: vi.fn().mockResolvedValue(undefined),
			mapParser: { parsedata: vi.fn().mockResolvedValue({}) },
			mapCreator: { canvasMap: vi.fn().mockResolvedValue(["", "", ""]) }
		};

		adapterMock = {
			setTimeout, clearTimeout,
			namespace: "roborock.0",
			log: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), silly: vi.fn() },
			setStateChanged: vi.fn().mockResolvedValue(undefined),
			setState: vi.fn(),
			ensureState: vi.fn().mockResolvedValue(undefined),
			setFolderNotExistsAsync: vi.fn().mockResolvedValue(undefined),
			getStateAsync: vi.fn().mockResolvedValue(undefined),
			getStatesAsync: vi.fn().mockResolvedValue({}),
			getObjectAsync: vi.fn().mockResolvedValue({ common: {} }),
			extendObject: vi.fn().mockResolvedValue(undefined),
			setObject: vi.fn().mockResolvedValue(undefined),
			setObjectNotExistsAsync: vi.fn().mockResolvedValue(undefined),
			requestsHandler: requestsHandlerMock,
			getDeviceProtocolVersion: vi.fn().mockResolvedValue("1.0"),
			translations: {},
			http_api: {
				getFwFeaturesResult: vi.fn(),
				storeFwFeaturesResult: vi.fn(),
				getRobotModel: vi.fn().mockReturnValue("roborock.vacuum.a70"),
				getDevices: vi.fn().mockReturnValue([]) // For V1ConsumableService
			},
			rLog: vi.fn(),
			translationManager: {
				get: vi.fn().mockImplementation((key, def) => def || key),
			},
		};
		depsMock = {
			adapter: adapterMock,
			http_api: { storeFwFeaturesResult: vi.fn(), getFwFeaturesResult: vi.fn() },
			ensureState: vi.fn().mockResolvedValue(undefined), // deps.ensureState
			setFolderNameAsync: vi.fn().mockResolvedValue(undefined),
			setFolderNotExistsAsync: vi.fn().mockResolvedValue(undefined),
			log: adapterMock.log,
			config: { staticFeatures: [] }
		} as unknown as FeatureDependencies;
	});

	class TestVacuum extends V1VacuumFeatures {
		protected getDynamicFeatures(): Set<Feature> {
			return new Set();
		}
		public async detectAndApplyRuntimeFeatures(): Promise<boolean> {
			return false;
		}
	}

	it.each([null, undefined, [], {}, ["ok"], { state: "3" }])("rejects invalid refreshed V1 status %j without writes", async result => {
		const vacuum = new TestVacuum(depsMock, "duid1", "roborock.vacuum.a70", { staticFeatures: [] });
		requestsHandlerMock.sendRequest.mockResolvedValue(result);
		await expect(vacuum.refreshStatus()).rejects.toThrow("Invalid");
		expect(adapterMock.setStateChanged).not.toHaveBeenCalled();
	});

	it("accepts wrapped V1 status and finishes after writes", async () => {
		const vacuum = new TestVacuum(depsMock, "duid1", "roborock.vacuum.a70", { staticFeatures: [] });
		requestsHandlerMock.sendRequest.mockResolvedValue({ data: [{ state: 3 }], version: "1.0" });
		await vacuum.refreshStatus();
		expect(adapterMock.setStateChanged).toHaveBeenCalledWith("Devices.duid1.deviceStatus.state", { val: 3, ack: true });
	});

	it("should parse dss bitmask correctly in updateDockingStationStatus", async () => {
		const vacuum = new TestVacuum(depsMock, "duid1", "roborock.vacuum.a70", { staticFeatures: [Feature.DockingStationStatus] });
		// 15995 (dec) = 11111001111011 (bin)
		const dss = 15995;

		await vacuum.initialize();
		console.log("Applied Features after init:", Array.from((vacuum as any).appliedFeatures));

		await vacuum.updateDockingStationStatus(dss);

		const calls = adapterMock.setStateChanged.mock.calls;
		// Filter calls for dockingStationStatus
		const dssCalls = calls.filter((c: any[]) => c[0].includes("dockingStationStatus"));

		const isUpdown = dssCalls.find((c: any[]) => c[0].endsWith("isUpdownWaterReady"));
		expect(isUpdown).toBeDefined();
		expect(isUpdown![1]).toHaveProperty("val", 3);

		const clearBox = dssCalls.find((c: any[]) => c[0].endsWith("clearWaterBoxStatus"));
		expect(clearBox).toBeDefined();
		expect(clearBox![1]).toHaveProperty("val", 2);
	});

	it.each([2 ** 49 + 7, 2 ** 48, undefined])("checks new_feature_info once and gates both buttons (%s)", async bits => {
		const vacuum = new TestVacuum(depsMock, "test", "model");
		vacuum.protocolVersion = "1.0";
		vi.spyOn(vacuum, "updateRoomMapping").mockResolvedValue(undefined);
		const send = requestsHandlerMock.sendRequest;
		const status = [{ state: 3, map_status: 1, in_fresh_state: 1 }];
		send.mockResolvedValueOnce(status).mockResolvedValueOnce([{ new_feature_info: bits, feature_info: [120], max_bak_map: 1 }]).mockResolvedValueOnce(status);
		await vacuum.updateStatus();
		await vacuum.updateStatus();
		expect(send).toHaveBeenNthCalledWith(2, "test", "app_get_init_status", [], { retries: 0 });
		expect(send).toHaveBeenCalledTimes(3);
		for (const name of ["manual_bak_map", "recover_multi_map"]) {
			expect(vacuum.commands[name]).toBeUndefined();
			if (bits !== 2 ** 49 + 7) {
				expect(vacuum.getCommandSpec("mapBackups.manual", name)).toBeUndefined();
				await expect(vacuum.executeDeviceCommand(name)).rejects.toThrow(/unsupported/);
			} else {
				expect(vacuum.getCommandSpec("mapBackups.manual", name)).toMatchObject({ type: "boolean", role: "button", def: false });
				expect(adapterMock.setState).toHaveBeenCalledWith(`Devices.test.mapBackups.manual.${name}`, false, true);
			}
		}
		if (bits === 2 ** 49 + 7) {
			const maps = [{ map_info: [{ mapFlag: 0 }] }];
			send.mockResolvedValueOnce(maps).mockResolvedValueOnce(status).mockResolvedValueOnce(["ok"]).mockResolvedValueOnce(maps);
			expect(await vacuum.executeDeviceCommand("manual_bak_map")).toBe(true);
			expect(send).toHaveBeenCalledWith("test", "manual_bak_map", { map_flag: 0 }, { priority: 1, retries: 0 });
		}
	});

	it.each([
		{ feature_info: [120], new_feature_info_str: "8" + "0".repeat(37) },
		{ feature_info: [120], new_feature_info_str: "invalid" },
		{ feature_info: [null] }, {}, { feature_info: [] }
	])("does not expose local restore for cloud or unverified devices: %j", async info => {
		const vacuum = new TestVacuum(depsMock, "test", "model");
		vacuum.protocolVersion = "1.0";
		vi.spyOn(vacuum, "updateRoomMapping").mockResolvedValue(undefined);
		requestsHandlerMock.sendRequest.mockResolvedValueOnce([{ state: 3, map_status: 1, lab_status: 1 }])
			.mockResolvedValueOnce([{ ...info, new_feature_info: 2 ** 49 }]);
		await vacuum.updateStatus();
		expect(vacuum.getCommandFolders().some(folder => folder.startsWith("mapBackups"))).toBe(false);
		await expect(vacuum.executeDeviceCommand("recover_multi_map")).rejects.toThrow(/unsupported/);
		expect(requestsHandlerMock.sendRequest).toHaveBeenCalledTimes(2);
	});

	const idle = { state: 3, in_fresh_state: 1, lab_status: 1 };
	const history = [[2, 1700000000], [3, 1600000000], [1, 1500000000]];

	async function singleMap(entries: unknown = history) {
		const vacuum = new TestVacuum(depsMock, "test", "model");
		vacuum.protocolVersion = "1.0";
		requestsHandlerMock.sendRequest.mockResolvedValueOnce([idle])
			.mockResolvedValueOnce([{ feature_info: [101, 105], new_feature_info: 2 ** 49 }])
			.mockResolvedValueOnce({ data: entries, version: "1.0" });
		await vacuum.updateStatus();
		return vacuum;
	}

	it("retries failed backup discovery on a later poll without repeating successful detection", async () => {
		const vacuum = new TestVacuum(depsMock, "test", "model");
		vacuum.protocolVersion = "1.0";
		const send = requestsHandlerMock.sendRequest;
		send.mockResolvedValueOnce([idle]).mockRejectedValueOnce(new Error("timeout"))
			.mockResolvedValueOnce([idle]).mockResolvedValueOnce([{ feature_info: [120], new_feature_info: 2 ** 49 }])
			.mockResolvedValueOnce([idle]);
		await vacuum.updateStatus();
		await vacuum.updateStatus();
		expect(vacuum.getCommandSpec("mapBackups.manual", "manual_bak_map")).toBeDefined();
		await vacuum.updateStatus();
		expect(send).toHaveBeenCalledTimes(5);
	});

	it("offers only single-map history, with manual and newest automatic entries", async () => {
		const vacuum = await singleMap();
		expect(vacuum.hasCommandFolder("mapBackups.manual")).toBe(false);
		expect(vacuum.getCommandSpec("mapBackups.history", "get_recover_maps")).toMatchObject({ role: "button" });
		expect(vacuum.getCommandSpec("mapBackups.history", "recover_map")).toMatchObject({ role: "button" });
		expect(requestsHandlerMock.sendRequest).toHaveBeenLastCalledWith("test", "get_recover_maps", []);
		expect(depsMock.ensureState).toHaveBeenCalledWith("Devices.test.mapBackups.history.selectedId", expect.objectContaining({
			type: "number", write: true, states: { "-1": expect.any(String), "3": expect.stringContaining("Manual"), "2": expect.stringContaining("Automatic") }
		}));
		expect(adapterMock.setStateChanged).toHaveBeenCalledWith("Devices.test.mapBackups.history.maps.3.time", { val: 1600000000000, ack: true });
		expect(adapterMock.setState).toHaveBeenCalledWith("Devices.test.mapBackups.history.selectedId", -1, true);
	});

	it("clears history if storage is disabled during publication", async () => {
		const vacuum = await singleMap();
		const send = requestsHandlerMock.sendRequest;
		send.mockResolvedValueOnce(history).mockResolvedValueOnce([{ ...idle, lab_status: 0 }]);
		vi.mocked(depsMock.setFolderNotExistsAsync).mockImplementationOnce(async () => {
			await vacuum.updateStatus();
		});
		await vacuum.executeDeviceCommand("get_recover_maps");
		expect(adapterMock.setStateChanged).toHaveBeenCalledWith("Devices.test.mapBackups.history.maps.3.time", { val: 0, ack: true });
		await expect(vacuum.selectMapHistory(3)).rejects.toThrow();
	});

	it("never arms an unacknowledged history choice", async () => {
		const vacuum = await singleMap();
		await vacuum.selectMapHistory(2);
		adapterMock.setState.mockRejectedValueOnce(new Error("state failed"));
		await expect(vacuum.selectMapHistory(3)).rejects.toThrow("state failed");
		await expect(vacuum.executeDeviceCommand("recover_map")).rejects.toThrow(/Select/);
		expect(requestsHandlerMock.sendRequest).toHaveBeenCalledTimes(3);
	});

	it("selects locally and only restores the selected history ID on explicit confirmation", async () => {
		const vacuum = await singleMap();
		const rooms = vi.spyOn(vacuum, "updateRoomMapping").mockResolvedValue(undefined);
		const image = vi.spyOn(vacuum, "updateMap").mockResolvedValue(undefined);
		const send = requestsHandlerMock.sendRequest;
		await expect(vacuum.executeDeviceCommand("recover_map")).rejects.toThrow(/select/i);
		await vacuum.selectMapHistory(3);
		expect(send).toHaveBeenCalledTimes(3);
		expect(adapterMock.setState).toHaveBeenCalledWith("Devices.test.mapBackups.history.selectedId", 3, true);
		send.mockResolvedValueOnce(history).mockResolvedValueOnce([idle]).mockResolvedValueOnce(["ok"]).mockResolvedValueOnce(history);
		expect(await vacuum.executeDeviceCommand("recover_map")).toBe(true);
		expect(send).toHaveBeenNthCalledWith(6, "test", "recover_map", [3], { retries: 0, priority: 1 });
		expect(rooms).toHaveBeenCalledOnce();
		expect(image).toHaveBeenCalledOnce();
		await expect(vacuum.executeDeviceCommand("recover_map")).rejects.toThrow(/select/i);
		expect(send).toHaveBeenCalledTimes(7);
	});

	it("only enables history once map saving is enabled, never for a multi-floor robot with one floor", async () => {
		for (const features of [[101], [101, "120"]]) {
			const vacuum = new TestVacuum(depsMock, "test", "model");
			vacuum.protocolVersion = "1.0";
			requestsHandlerMock.sendRequest.mockResolvedValueOnce([{ ...idle, lab_status: 0 }])
				.mockResolvedValueOnce([{ feature_info: features }]).mockResolvedValueOnce([idle]);
			await vacuum.updateStatus();
			expect(vacuum.hasCommandFolder("mapBackups.history")).toBe(false);
			if (features.length === 1) requestsHandlerMock.sendRequest.mockResolvedValueOnce(history);
			await vacuum.updateStatus();
			expect(vacuum.hasCommandFolder("mapBackups.history")).toBe(features.length === 1);
		}
	});

	it("clears old choices and timestamps on history refresh, including ID zero", async () => {
		const vacuum = await singleMap([[0, 100]]);
		await vacuum.selectMapHistory(0);
		requestsHandlerMock.sendRequest.mockResolvedValueOnce([]);
		await vacuum.executeDeviceCommand("get_recover_maps");
		expect(adapterMock.setStateChanged).toHaveBeenCalledWith("Devices.test.mapBackups.history.maps.0.time", { val: 0, ack: true });
		await expect(vacuum.executeDeviceCommand("recover_map")).rejects.toThrow(/select/i);
		await expect(vacuum.selectMapHistory(0)).rejects.toThrow(/invalid/i);
	});

	it.each([[[3, 1700000000]], [[3, 1600000000], [3, 1600000000]], [[3, null]], []].map(data => ({ data })))("rejects stale or ambiguous history: %j", async ({ data }) => {
		const vacuum = await singleMap();
		await vacuum.selectMapHistory(3);
		requestsHandlerMock.sendRequest.mockResolvedValueOnce(data);
		await expect(vacuum.executeDeviceCommand("recover_map")).rejects.toThrow(/history/);
		expect(requestsHandlerMock.sendRequest).toHaveBeenCalledTimes(4);
		await expect(vacuum.executeDeviceCommand("recover_map")).rejects.toThrow(/select/i);
	});

	it.each([{ in_fresh_state: 0 }, { lab_status: 0 }, { state: 5 }, { in_cleaning: 1 }])("guards history restores with fresh robot status %j", async changes => {
		const vacuum = await singleMap();
		await vacuum.selectMapHistory(2);
		requestsHandlerMock.sendRequest.mockResolvedValueOnce(history).mockResolvedValueOnce([{ ...idle, ...changes }]);
		await expect(vacuum.executeDeviceCommand("recover_map")).rejects.toThrow(/not ready/i);
		expect(requestsHandlerMock.sendRequest).toHaveBeenCalledTimes(5);
	});

	it("prevents overlapping history writes, consumes the choice even on timeout and never retries", async () => {
		const vacuum = await singleMap();
		await vacuum.selectMapHistory(3);
		const send = requestsHandlerMock.sendRequest;
		send.mockResolvedValueOnce(history).mockResolvedValueOnce([idle]).mockRejectedValueOnce(new Error("timeout"));
		await Promise.all([
			expect(vacuum.executeDeviceCommand("recover_map")).rejects.toThrow("timeout"),
			expect(vacuum.executeDeviceCommand("recover_map")).rejects.toThrow(/busy/)
		]);
		await expect(vacuum.executeDeviceCommand("recover_map")).rejects.toThrow(/select/i);
		expect(send).toHaveBeenCalledTimes(6);
	});

	it("invalidates an armed choice when storage is disabled or a refresh fails", async () => {
		const vacuum = await singleMap();
		await vacuum.selectMapHistory(3);
		requestsHandlerMock.sendRequest.mockResolvedValueOnce([{ ...idle, lab_status: 0 }]);
		await vacuum.updateStatus();
		await expect(vacuum.executeDeviceCommand("recover_map")).rejects.toThrow(/select/i);
		expect(requestsHandlerMock.sendRequest).toHaveBeenCalledTimes(4);
		requestsHandlerMock.sendRequest.mockResolvedValueOnce([idle]).mockResolvedValueOnce(history);
		await vacuum.updateStatus();
		await vacuum.selectMapHistory(3);
		requestsHandlerMock.sendRequest.mockRejectedValueOnce(new Error("offline"));
		await expect(vacuum.executeDeviceCommand("get_recover_maps")).rejects.toThrow("offline");
		expect(adapterMock.setState).toHaveBeenLastCalledWith("Devices.test.mapBackups.history.selectedId", -1, true);
		await expect(vacuum.selectMapHistory(3)).rejects.toThrow(/invalid/i);
	});

	function cloudFixture() {
		const maps = new V1MapService(depsMock, "test");
		const load = vi.fn().mockResolvedValue([]);
		Object.assign(depsMock.http_api, { isDeviceOwner: () => true, getCloudMapBackups: load });
		requestsHandlerMock.sendRequest.mockResolvedValue({ status: 3 });
		return { maps, load, cloud: new V1CloudMapBackups(depsMock, "test", maps) };
	}

	it.each([0, 1])("keeps cloud transition via %i while waiting for the RPC reply", async intermediate => {
		const { cloud, maps } = cloudFixture();
		await cloud.observe(2);
		vi.spyOn(maps, "updateMultiMapsList").mockResolvedValue([{ mapFlag: 0 }]);
		const send = requestsHandlerMock.sendRequest;
		const prepare = () => send.mockResolvedValueOnce({ status: 3 })
			.mockResolvedValueOnce([{ ...idle, map_status: 1, back_up_migration: 2 }]);
		prepare().mockImplementationOnce(async () => {
			await cloud.observe(intermediate);
			await cloud.observe(2);
			return ["ok"];
		});
		await cloud.run("app_backup_file_to_server");
		prepare().mockResolvedValueOnce(["ok"]);
		await expect(cloud.run("app_backup_file_to_server")).resolves.toBeUndefined();
		await cloud.observe(2);
		await expect(cloud.run("app_backup_file_to_server")).rejects.toThrow(/progress/);
	});

	it("discards pre-restore rooms even if the new room lookup fails", async () => {
		const { maps, cloud } = cloudFixture();
		await cloud.observe(4);
		const cache = maps as unknown as { mappedRooms: unknown };
		cache.mappedRooms = [[1, 2]];
		vi.spyOn(maps, "updateMultiMapsList").mockResolvedValue(null);
		vi.spyOn(maps, "updateRoomMapping").mockResolvedValue(false);
		const image = vi.spyOn(maps, "updateMap").mockResolvedValue(undefined);
		await cloud.observe(5);
		expect(cache.mappedRooms).toBeNull();
		expect(image).toHaveBeenCalledOnce();
	});

	it("reloads cloud metadata after transient failure without a status transition", async () => {
		const { load, cloud } = cloudFixture();
		load.mockRejectedValueOnce(new Error("offline"));
		await cloud.observe(0);
		await cloud.observe(0);
		await cloud.observe(0);
		expect(load).toHaveBeenCalledTimes(2);
	});

	it.each(["app_backup_file_to_server", "app_recover_server_backup_file"])("gates %s on owned cloud maps, consent and fresh status", async method => {
		const vacuum = new TestVacuum(depsMock, "test", "model");
		vacuum.protocolVersion = "1.0";
		vi.spyOn(vacuum, "updateRoomMapping").mockResolvedValue(undefined);
		const entry = { mapId: 3, name: "Floor", backupTime: 123000 };
		const load = vi.fn().mockResolvedValue([entry]);
		const owner = vi.fn().mockReturnValue(true);
		Object.assign(depsMock.http_api, { isDeviceOwner: owner, getCloudMapBackups: load });
		const send = requestsHandlerMock.sendRequest;
		const status = [{ state: 3, in_fresh_state: 1, map_status: 13, back_up_migration: method === "app_backup_file_to_server" ? 2 : 5 }];
		const init = [{ feature_info: [120], new_feature_info_str: ((1n << 151n) | (1n << 167n)).toString(16) }];
		const maps = [{ map_info: [{ mapFlag: 3 }] }];
		send.mockResolvedValueOnce(status).mockResolvedValueOnce(init).mockResolvedValueOnce({ status: 3 });
		await vacuum.updateStatus();
		expect(send).toHaveBeenCalledWith("test", "app_get_robot_setting", { name: "enable_file_back_up" }, { retries: 0 });
		expect(adapterMock.setStateChanged).toHaveBeenCalledWith("Devices.test.mapBackups.cloud.maps.3.backupTime", { val: 123000, ack: true });
		expect(vacuum.getCommandSpec("mapBackups.cloud", method)).toMatchObject({ role: "button" });
		owner.mockReturnValueOnce(false);
		await expect(vacuum.executeDeviceCommand(method)).rejects.toThrow();
		send.mockResolvedValueOnce({ status: 1 });
		await expect(vacuum.executeDeviceCommand(method)).rejects.toThrow();
		expect(load).toHaveBeenCalledTimes(1);
		send.mockResolvedValueOnce({ status: 3 }).mockResolvedValueOnce(maps).mockResolvedValueOnce(status).mockResolvedValueOnce(["ok"]);
		await expect(vacuum.executeDeviceCommand(method)).resolves.toBe(true);
		expect(send).toHaveBeenCalledWith("test", method, { map_index: 3, full: 0 }, { priority: 1, retries: 0 });
		await expect(vacuum.executeDeviceCommand(method)).rejects.toThrow(/progress/);
		const start = method === "app_backup_file_to_server" ? 1 : 4;
		const service = (vacuum as any).mapService as V1MapService;
		vi.spyOn(service, "updateMap").mockResolvedValue(undefined);
		vi.spyOn(service, "updateRoomMapping").mockResolvedValue(true);
		send.mockResolvedValueOnce([{ ...status[0], back_up_migration: start }]);
		await vacuum.updateStatus();
		send.mockResolvedValueOnce([{ ...status[0], back_up_migration: start + 1 }]);
		if (start === 4) send.mockResolvedValueOnce(maps);
		send.mockResolvedValueOnce({ status: 3 });
		await vacuum.updateStatus();
		expect(load).toHaveBeenCalledTimes(3);
		load.mockResolvedValue([{ ...entry, backupTime: 124000 }]);
		send.mockResolvedValueOnce({ status: 3 }).mockResolvedValueOnce(maps).mockResolvedValueOnce(status);
		await expect(vacuum.executeDeviceCommand(method)).rejects.toThrow(/changed/);
		expect(adapterMock.setStateChanged).toHaveBeenCalledWith("Devices.test.mapBackups.cloud.maps.3.backupTime", { val: 124000, ack: true });
		send.mockResolvedValueOnce({ status: 3 }).mockResolvedValueOnce(maps).mockResolvedValueOnce(status).mockResolvedValueOnce(["ok"]);
		await expect(vacuum.executeDeviceCommand(method)).resolves.toBe(true);
		expect(send).toHaveBeenLastCalledWith("test", method, { map_index: 3, full: 0 }, { priority: 1, retries: 0 });
	});

	it("shows readable cloud status labels without extra controls", async () => {
		const { cloud } = cloudFixture();
		adapterMock.translations = { map_backup_processing: "Läuft", back_up_migration: "Sicherungsstatus" };
		await cloud.observe(1);
		for (const field of ["back_up_migration", "recover_migration"]) {
			expect(depsMock.ensureState).toHaveBeenCalledWith(`Devices.test.mapBackups.cloud.${field}`, expect.objectContaining({
				type: "number", write: false, states: { 0: "Idle", 1: "Läuft", 2: "Succeeded", 3: "Failed" }
			}));
		}
		expect(adapterMock.setStateChanged).toHaveBeenCalledWith("Devices.test.mapBackups.cloud.back_up_migration", { val: 1, ack: true });
	});

	it("shows a read-only timestamp even before the first manual backup", async () => {
		const maps = new V1MapService(depsMock, "test");
		adapterMock.getObjectAsync.mockResolvedValue(null);
		requestsHandlerMock.sendRequest.mockResolvedValueOnce([{ map_info: [{ mapFlag: 0 }] }]);
		await maps.updateMultiMapsList();
		await maps.enableManualBackups();
		const path = "Devices.test.mapBackups.manual.maps.0.add_time";
		expect(depsMock.ensureState).toHaveBeenCalledWith(path, expect.objectContaining({ role: "value.time", write: false }));
		expect(adapterMock.setStateChanged).toHaveBeenCalledWith(path, { val: 0, ack: true });
	});

	it("handles versioned L01 responses from detection through backup", async () => {
		const vacuum = new TestVacuum(depsMock, "test", "model");
		vacuum.protocolVersion = "L01";
		vi.spyOn(vacuum, "updateRoomMapping").mockResolvedValue(undefined);
		const wrap = (data: unknown) => ({ data: [data], version: "L01" });
		const status = wrap({ state: 3, map_status: 1, in_fresh_state: 1 });
		const maps = wrap({ map_info: [{ mapFlag: 0 }] });
		requestsHandlerMock.sendRequest.mockResolvedValueOnce(status).mockResolvedValueOnce(wrap({ new_feature_info: 2 ** 49, feature_info: [120] }))
			.mockResolvedValueOnce(maps).mockResolvedValueOnce(status).mockResolvedValueOnce(wrap("ok")).mockResolvedValueOnce(maps);
		await vacuum.updateStatus();
		await expect(vacuum.executeDeviceCommand("manual_bak_map")).resolves.toBe(true);
	});

	it("publishes the first backup time in ms and clears a removed backup", async () => {
		const vacuum = new TestVacuum(depsMock, "test", "model");
		const id = "Devices.test.mapBackups.manual.maps.0.add_time";
		vacuum.protocolVersion = "1.0";
		vi.spyOn(vacuum, "updateRoomMapping").mockResolvedValue(undefined);
		requestsHandlerMock.sendRequest.mockResolvedValueOnce([{ state: 3, map_status: 1 }]).mockResolvedValueOnce([{ feature_info: [120], new_feature_info: 2 ** 49 }]);
		await vacuum.updateStatus();
		requestsHandlerMock.sendRequest.mockResolvedValueOnce([{ map_info: [{ mapFlag: 0, add_time: 123, bak_maps: [{ add_time: 1600000000 }] }] }]);
		await vacuum.updateMultiMapsList();
		expect(depsMock.ensureState).toHaveBeenCalledWith(id, expect.objectContaining({ type: "number", role: "value.time", write: false }));
		expect(adapterMock.setStateChanged).toHaveBeenCalledWith(id, { val: 1600000000000, ack: true });
		requestsHandlerMock.sendRequest.mockResolvedValueOnce([{ map_info: [{ mapFlag: 0, bak_maps: [] }] }]);
		await vacuum.updateMultiMapsList();
		expect(adapterMock.setStateChanged).toHaveBeenCalledWith(id, { val: 0, ack: true });
	});

	it("clears stale timestamps when discovery follows the first valid map list", async () => {
		const maps = new V1MapService(depsMock, "test");
		const id = "Devices.test.mapBackups.manual.maps.0.add_time";
		adapterMock.getStatesAsync.mockResolvedValue({ [`roborock.0.${id}`]: { val: 123000 } });
		requestsHandlerMock.sendRequest.mockResolvedValueOnce([{ map_info: [] }]);
		await maps.updateMultiMapsList();
		await maps.enableManualBackups();
		expect(adapterMock.setStateChanged).toHaveBeenCalledWith(id, { val: 0, ack: true });
	});

	it.each([[], [{ mapFlag: 1 }]])("clears timestamps for removed floors %#", async (...args) => {
		const maps = new V1MapService(depsMock, "test");
		const id = "Devices.test.mapBackups.manual.maps.0.add_time";
		adapterMock.getStatesAsync.mockResolvedValue({ [`roborock.0.${id}`]: { val: 123000 } });
		await maps.enableManualBackups();
		requestsHandlerMock.sendRequest.mockResolvedValueOnce([{ map_info: args }]);
		await maps.updateMultiMapsList();
		expect(adapterMock.setStateChanged).toHaveBeenCalledWith(id, { val: 0, ack: true });
	});

	it.each([0, 3])("backs up only the fresh active map %i and reloads the list", async flag => {
		const service = new V1MapService(depsMock, "test");
		service.updateCurrentMapIndex(4);
		const maps = [{ map_info: [{ mapFlag: 1 }, { mapFlag: flag }] }];
		const send = requestsHandlerMock.sendRequest;
		send.mockResolvedValueOnce(maps).mockResolvedValueOnce([{ state: 8, map_status: flag * 4 + 1, in_cleaning: 0, in_fresh_state: 1 }])
			.mockResolvedValueOnce(["ok"]).mockResolvedValueOnce(maps);
		await service.runMapBackup("manual_bak_map");
		expect(send).toHaveBeenNthCalledWith(3, "test", "manual_bak_map", { map_flag: flag }, { priority: 1, retries: 0 });
		expect(send).toHaveBeenNthCalledWith(4, "test", "get_multi_maps_list", []);
	});

	it.each([
		{ state: 5, map_status: 1 }, { state: 8, map_status: 1, in_cleaning: 1 },
		{ state: 3, map_status: 250 }, { state: 3 }, { state: 3, map_status: 9 },
		{ state: 3, map_status: 1, in_fresh_state: 0 }, { state: 3, map_status: 1, in_fresh_state: undefined }
	])("does not write for busy, unknown or unmatched status %j", async status => {
		const service = new V1MapService(depsMock, "test");
		const send = requestsHandlerMock.sendRequest;
		send.mockResolvedValueOnce([{ map_info: [{ mapFlag: 0 }] }]).mockResolvedValueOnce([{ in_fresh_state: 1, ...status }]);
		await expect(service.runMapBackup("manual_bak_map")).rejects.toThrow();
		expect(send).toHaveBeenCalledTimes(2);
	});

	it("requires another press when the manual backup changed", async () => {
		const service = new V1MapService(depsMock, "test");
		const send = requestsHandlerMock.sendRequest;
		const list = (time: number) => [{ map_info: [{ mapFlag: 0, bak_maps: [{ add_time: time }] }] }];
		await service.enableManualBackups();
		send.mockResolvedValueOnce(list(123));
		await service.updateMultiMapsList();
		send.mockResolvedValueOnce(list(456)).mockResolvedValueOnce([{ ...idle, map_status: 1 }]);
		await expect(service.runMapBackup("recover_multi_map")).rejects.toThrow(/changed/);
		expect(send).toHaveBeenCalledTimes(3);
		expect(adapterMock.setStateChanged).toHaveBeenCalledWith("Devices.test.mapBackups.manual.maps.0.add_time", { val: 456000, ack: true });
		vi.spyOn(service, "updateRoomMapping").mockResolvedValue(true);
		vi.spyOn(service, "updateMap").mockResolvedValue(undefined);
		send.mockResolvedValueOnce(list(456)).mockResolvedValueOnce([{ ...idle, map_status: 1 }])
			.mockResolvedValueOnce(["ok"]).mockResolvedValueOnce(list(456));
		await service.runMapBackup("recover_multi_map");
		expect(send).toHaveBeenNthCalledWith(6, "test", "recover_multi_map", { map_flag: 0 }, { priority: 1, retries: 0 });
	});

	it.each([true, false])("restores only a verified backup of the active floor (present: %s)", async present => {
		const service = new V1MapService(depsMock, "test");
		const rooms = vi.spyOn(service, "updateRoomMapping").mockResolvedValue(true);
		const image = vi.spyOn(service, "updateMap").mockResolvedValue(undefined);
		const backup = [{ mapFlag: 99, add_time: 123 }];
		const maps = [{ map_info: [{ mapFlag: 0, bak_maps: backup }, { mapFlag: 2, bak_maps: present ? backup : [] }] }];
		const send = requestsHandlerMock.sendRequest;
		send.mockResolvedValueOnce(maps).mockResolvedValueOnce([{ state: 3, map_status: 9, in_fresh_state: 1 }])
			.mockResolvedValueOnce(["ok"]).mockResolvedValueOnce(maps);
		const operation = service.runMapBackup("recover_multi_map");
		if (!present) {
			await expect(operation).rejects.toThrow(/backup/);
			expect(send).toHaveBeenCalledTimes(2);
			return;
		}
		await operation;
		expect(send).toHaveBeenNthCalledWith(3, "test", "recover_multi_map", { map_flag: 2 }, { priority: 1, retries: 0 });
		expect(rooms).toHaveBeenCalledOnce();
		expect(image).toHaveBeenCalledOnce();
	});

	it.each(["manual_bak_map", "recover_multi_map"] as const)("blocks %s with zero capacity or ambiguous backups", async method => {
		const service = new V1MapService(depsMock, "test");
		const send = requestsHandlerMock.sendRequest;
		for (const capacity of [0, 2, undefined]) {
			const bak_maps = Array.from({ length: capacity ?? 2 }, (_, i) => ({ add_time: 123 + i }));
			send.mockImplementation(async (_id: string, rpc: string) => rpc === "get_multi_maps_list"
				? [{ max_bak_map: capacity, map_info: [{ mapFlag: 0, bak_maps }] }]
				: [{ state: 3, map_status: 1, in_fresh_state: 1 }]);
			await expect(service.runMapBackup(method)).rejects.toThrow(/capacity|multiple/);
			expect(send.mock.calls.some((call: unknown[]) => call[1] === method)).toBe(false);
		}
	});

	it("blocks overlapping commands and releases the lock after a timeout without retry", async () => {
		const service = new V1MapService(depsMock, "test");
		const send = requestsHandlerMock.sendRequest;
		const maps = [{ map_info: [{ mapFlag: 0 }] }];
		const status = [{ state: 3, map_status: 1, in_fresh_state: 1 }];
		send.mockResolvedValueOnce(maps).mockResolvedValueOnce(status).mockRejectedValueOnce(new Error("timeout"));
		const first = service.runMapBackup("manual_bak_map");
		await Promise.all([
			expect(service.runMapBackup("recover_multi_map")).rejects.toThrow(/in progress/),
			expect(first).rejects.toThrow("timeout")
		]);
		expect(send).toHaveBeenCalledTimes(3);
		send.mockResolvedValueOnce(maps).mockResolvedValueOnce(status).mockResolvedValueOnce(["retry"]);
		await expect(service.runMapBackup("manual_bak_map")).rejects.toThrow(/unconfirmed/);
		expect(send).toHaveBeenCalledTimes(6);
	});

	it("should parse get_multi_maps_list and create floors structure", async () => {
		const vacuum = new TestVacuum(depsMock, "duid1", "roborock.vacuum.a70", { staticFeatures: [] });

		// Mock response
		const mapResponse = [{
			max_multi_map: 4,
			max_bak_map: 1,
			multi_map_count: 2,
			map_info: [
				{ name: "Ground Floor", mapFlag: 0, add_time: 1600000000 },
				{ name: undefined, mapFlag: 1, add_time: 1600000001 }
			]
		}];

		requestsHandlerMock.sendRequest.mockResolvedValue(mapResponse);

		await vacuum.updateMultiMapsList();

		// Check Folder Creation
		expect(depsMock.setFolderNotExistsAsync).toHaveBeenCalledWith("Devices.duid1.floors");
		expect(depsMock.setFolderNotExistsAsync).toHaveBeenCalledWith("Devices.duid1.floors.0");
		expect(depsMock.setFolderNotExistsAsync).toHaveBeenCalledWith("Devices.duid1.floors.1");

		// Check States
		// Floor 0
		expect(adapterMock.setStateChanged).toHaveBeenCalledWith(expect.stringContaining("Devices.duid1.floors.0.name"), { val: "Ground Floor", ack: true });
		expect(adapterMock.setStateChanged).toHaveBeenCalledWith(expect.stringContaining("Devices.duid1.floors.0.mapFlag"), { val: 0, ack: true });

		// Floor 1 (Name fallback)
		expect(adapterMock.setStateChanged).toHaveBeenCalledWith(expect.stringContaining("Devices.duid1.floors.1.name"), { val: "Map 1", ack: true });

		// Load button existence
		// V1MapService calls deps.ensureState("Devices.duid1.floors.0.load", ...)
		expect(depsMock.ensureState).toHaveBeenCalledWith(
			"Devices.duid1.floors.0.load",
			expect.objectContaining({ role: "button" })
		);
	});

	it("should format get_clean_record_map parameters correctly based on protocol version", async () => {
		const vacuum = new TestVacuum(depsMock, "duid1", "roborock.vacuum.a70", { staticFeatures: [] });

		// Test B01 Protocol
		adapterMock.getDeviceProtocolVersion.mockResolvedValue("B01");
		requestsHandlerMock.sendRequest.mockResolvedValue(null);

		await (vacuum as any).getCleaningRecordMap(1234567890);

		expect(requestsHandlerMock.sendRequest).toHaveBeenCalledWith(
			"duid1",
			"get_clean_record_map",
			{ start_time: 1234567890 },
			expect.any(Object)
		);

		// Test Standard Protocol (1.0)
		adapterMock.getDeviceProtocolVersion.mockResolvedValue("1.0");
		requestsHandlerMock.sendRequest.mockClear();

		await (vacuum as any).getCleaningRecordMap(1234567890);

		expect(requestsHandlerMock.sendRequest).toHaveBeenCalledWith(
			"duid1",
			"get_clean_record_map",
			{ start_time: 1234567890 },
			expect.any(Object)
		);
	});

	it("should use set_clean_repeat_times for generated segment clean payloads", async () => {
		const vacuum = new TestVacuum(depsMock, "duid1", "roborock.vacuum.a144", { staticFeatures: [] });
		(vacuum as any).mapService.updateCurrentMapIndex(0);
		adapterMock.getStateAsync.mockImplementation(async (id: string) => {
			if (id === "Devices.duid1.commands.set_clean_repeat_times") return { val: 2 };
			return undefined;
		});
		requestsHandlerMock.sendRequest.mockResolvedValue({ state: 3, map_status: 0 });
		adapterMock.getStatesAsync.mockResolvedValue({
			"roborock.0.Devices.duid1.floors.0.7": { val: true },
			"roborock.0.Devices.duid1.floors.0.8": { val: false },
			"roborock.0.Devices.duid1.floors.0.9": { val: 1 }
		});

		const params = await vacuum.getCommandParams("app_segment_clean");

		expect(adapterMock.getStatesAsync).toHaveBeenCalledWith("roborock.0.Devices.duid1.floors.0.*");
		expect(params).toEqual([{
			segments: [7, 9],
			repeat: 2,
			clean_order_mode: 0,
			clean_mop: 0
		}]);
	});

	it("should ignore selected rooms from inactive or stale floors", async () => {
		const vacuum = new TestVacuum(depsMock, "duid1", "roborock.vacuum.a144", { staticFeatures: [] });
		(vacuum as any).mapService.updateCurrentMapIndex(0);
		requestsHandlerMock.sendRequest.mockResolvedValue({ state: 3, map_status: 0 });
		adapterMock.getStatesAsync.mockImplementation(async (pattern: string) => {
			expect(pattern).toBe("roborock.0.Devices.duid1.floors.0.*");
			return {
				"roborock.0.Devices.duid1.floors.0.17": { val: true },
				"roborock.0.Devices.duid1.floors.0.18": { val: true }
			};
		});

		const params = await vacuum.getCommandParams("app_segment_clean");

		expect(params).toEqual([{
			segments: [17, 18],
			repeat: 1,
			clean_order_mode: 0,
			clean_mop: 0
		}]);
	});

	it("should refresh a stale cached floor before collecting selected rooms", async () => {
		const vacuum = new TestVacuum(depsMock, "duid1", "roborock.vacuum.a144", { staticFeatures: [] });
		(vacuum as any).mapService.updateCurrentMapIndex(0);
		requestsHandlerMock.sendRequest.mockResolvedValue({ state: 3, map_status: 4 });
		adapterMock.getStatesAsync.mockResolvedValue({
			"roborock.0.Devices.duid1.floors.1.21": { val: true }
		});

		const params = await vacuum.getCommandParams("app_segment_clean");

		expect(requestsHandlerMock.sendRequest).toHaveBeenCalledWith("duid1", "get_prop", ["get_status"]);
		expect(adapterMock.getStatesAsync).toHaveBeenCalledWith("roborock.0.Devices.duid1.floors.1.*");
		expect(params).toEqual([{
			segments: [21],
			repeat: 1,
			clean_order_mode: 0,
			clean_mop: 0
		}]);
	});

	it("should fail closed while the robot is positioning", async () => {
		const vacuum = new TestVacuum(depsMock, "duid1", "roborock.vacuum.a144", { staticFeatures: [] });
		(vacuum as any).mapService.updateCurrentMapIndex(0);
		requestsHandlerMock.sendRequest.mockResolvedValue({ state: 3, map_status: 250 });

		const params = await vacuum.getCommandParams("app_segment_clean");

		expect(params).toEqual([]);
		expect(adapterMock.getStatesAsync).not.toHaveBeenCalled();
		expect(adapterMock.rLog).toHaveBeenCalledWith(
			"System",
			"duid1",
			"Warn",
			"1.0",
			undefined,
			"Cannot start segment cleaning because active map is unknown or robot is still positioning",
			"warn"
		);
	});

	it("should fail closed when refreshing robot status fails", async () => {
		const vacuum = new TestVacuum(depsMock, "duid1", "roborock.vacuum.a144", { staticFeatures: [] });
		(vacuum as any).mapService.updateCurrentMapIndex(0);
		requestsHandlerMock.sendRequest.mockRejectedValue(new Error("offline"));

		const params = await vacuum.getCommandParams("app_segment_clean");

		expect(params).toEqual([]);
		expect(adapterMock.getStatesAsync).not.toHaveBeenCalled();
		expect(adapterMock.rLog).toHaveBeenCalledWith(
			"System",
			"duid1",
			"Warn",
			"1.0",
			undefined,
			"Cannot start segment cleaning: Failed to fetch fresh robot status (offline)",
			"warn"
		);
	});

	it("should fail closed when fresh status omits map status even after a previously known floor", async () => {
		const vacuum = new TestVacuum(depsMock, "duid1", "roborock.vacuum.a144", { staticFeatures: [] });
		(vacuum as any).mapService.updateCurrentMapIndex(0);
		requestsHandlerMock.sendRequest.mockResolvedValue({ state: 3 });

		const params = await vacuum.getCommandParams("app_segment_clean");

		expect(params).toEqual([]);
		expect(adapterMock.getStatesAsync).not.toHaveBeenCalled();
		expect(adapterMock.rLog).toHaveBeenCalledWith(
			"System",
			"duid1",
			"Warn",
			"1.0",
			undefined,
			"Cannot start segment cleaning because active map is unknown or robot is still positioning",
			"warn"
		);
	});

	it("should use set_clean_repeat_times when explicit room ids are supplied", async () => {
		const vacuum = new TestVacuum(depsMock, "duid1", "roborock.vacuum.a144", { staticFeatures: [] });
		adapterMock.getStateAsync.mockResolvedValue({ val: "2" });

		const params = await vacuum.getCommandParams("app_segment_clean", [7]);

		expect(params).toEqual([{
			segments: [7],
			repeat: 2,
			clean_order_mode: 0,
			clean_mop: 0
		}]);
		expect(adapterMock.getStatesAsync).not.toHaveBeenCalled();
	});
});
