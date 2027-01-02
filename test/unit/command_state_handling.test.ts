import { describe, expect, it, vi } from "vitest";

vi.mock("@iobroker/adapter-core", () => ({
	Adapter: class MockAdapter {}
}));

vi.mock("go2rtc-static", () => ({
	default: ""
}));

describe("command state handling", () => {
	async function createSceneAdapter(sceneParam: string, sendRequest: ReturnType<typeof vi.fn>, commandSpy: ReturnType<typeof vi.fn>) {
		const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);
		const { Roborock } = await import("../../src/main");
		const handler = { protocolVersion: "L01" };
		const states = new Map<string, unknown>();
		const setState = vi.fn().mockImplementation(async (id: string, value: { val?: unknown } | unknown) => {
			states.set(id, value && typeof value === "object" && "val" in value ? value.val : value);
		});
		const getStateAsync = vi.fn().mockImplementation(async (id: string) => states.has(id) ? { val: states.get(id) } : null);

		return {
			adapter: Object.assign(Object.create(Roborock.prototype), {
				activeSceneQueueProcessors: new Set<string>(),
				config: { sceneExecutionMode: "local" },
				deviceFeatureHandlers: new Map([["duid1", handler]]),
				ensuredSceneQueueStates: new Set<string>(),
				setFolderNotExistsAsync: vi.fn().mockResolvedValue(undefined),
				ensureState: vi.fn().mockResolvedValue(undefined),
				getStateAsync,
				http_api: {
					getScenes: vi.fn().mockResolvedValue({
						result: [{
							id: 23,
							name: "Multi Step Program",
							param: sceneParam
						}]
					})
				},
				requestsHandler: {
					command: commandSpy,
					sendRequest
				},
				rLog: vi.fn(),
				setState,
				errorMessage
			}),
			handler
		};
	}

	async function drainSceneQueue(adapter: { activeSceneQueueProcessors: Set<string> }): Promise<void> {
		for (let attempt = 0; attempt < 20 && adapter.activeSceneQueueProcessors.size > 0; attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
	}

	it.each(["manual.manual_bak_map", "history.recover_map", "cloud.app_recover_server_backup_file"])("routes only the exact registered backup path %s", async path => {
		const { Roborock } = await import("../../src/main");
		const [group, method] = path.split(".");
		const handler = {
			hasCommandFolder: (folder: string) => folder === `mapBackups.${group}`,
			getCommandSpec: () => ({ type: "boolean", role: "button" })
		};
		const command = vi.fn();
		const adapter = Object.assign(Object.create(Roborock.prototype), {
			deviceFeatureHandlers: new Map([["test", handler]]), requestsHandler: { command },
			rLog: vi.fn(), catchError: vi.fn(), setResetTimeout: vi.fn()
		});
		const id = `roborock.0.Devices.test.mapBackups.${path}`;
		await adapter.onStateChange(id, { val: true, ack: true });
		await adapter.onStateChange(`${id}.extra`, { val: true, ack: false });
		await adapter.onStateChange(id, { val: true, ack: false });
		expect(command).toHaveBeenCalledExactlyOnceWith(handler, "test", method);
		expect(adapter.setResetTimeout).toHaveBeenCalledWith(id);
	});

	it("never forwards the local history selection to the transport", async () => {
		const { Roborock } = await import("../../src/main");
		const selectMapHistory = vi.fn();
		const command = vi.fn();
		const adapter = Object.assign(Object.create(Roborock.prototype), {
			deviceFeatureHandlers: new Map([["test", { selectMapHistory }]]),
			requestsHandler: { command }, rLog: vi.fn(), catchError: vi.fn()
		});
		const id = "roborock.0.Devices.test.mapBackups.history.selectedId";
		await adapter.onStateChange(id, { val: 3, ack: false });
		await adapter.onStateChange(id, { val: 3, ack: true });
		expect(selectMapHistory).toHaveBeenCalledExactlyOnceWith(3);
		expect(command).not.toHaveBeenCalled();
	});

	it("ignores stale command states that are no longer registered", async () => {
		const { Roborock } = await import("../../src/main");
		const commandSpy = vi.fn().mockResolvedValue(undefined);
		const handler = {
			protocolVersion: "1.0",
			hasCommandFolder: vi.fn().mockReturnValue(true),
			getCommandSpec: vi.fn().mockReturnValue(undefined)
		};
		const adapter = Object.assign(Object.create(Roborock.prototype), {
			deviceFeatureHandlers: new Map([["duid1", handler]]),
			requestsHandler: { command: commandSpy },
			rLog: vi.fn(),
			catchError: vi.fn()
		});

		await adapter.onStateChange("roborock.0.Devices.duid1.commands.app_start_dust_collection", {
			val: true,
			ack: false
		});

		expect(handler.getCommandSpec).toHaveBeenCalledWith("commands", "app_start_dust_collection");
		expect(commandSpy).not.toHaveBeenCalled();
		expect(adapter.catchError).not.toHaveBeenCalled();
	}, 10000);

	it("refreshes consumables after resetting a consumable and resets the button", async () => {
		const { Roborock } = await import("../../src/main");
		const commandSpy = vi.fn().mockResolvedValue(undefined);
		const updateConsumablesSpy = vi.fn().mockResolvedValue(undefined);
		const setResetTimeoutSpy = vi.fn();
		const handler = {
			protocolVersion: "1.0",
			updateConsumables: updateConsumablesSpy
		};
		const adapter = Object.assign(Object.create(Roborock.prototype), {
			deviceFeatureHandlers: new Map([["duid1", handler]]),
			requestsHandler: { command: commandSpy },
			setResetTimeout: setResetTimeoutSpy,
			rLog: vi.fn(),
			catchError: vi.fn()
		});

		const stateId = "roborock.0.Devices.duid1.resetConsumables.reset_sensor";
		await adapter.onStateChange(stateId, { val: true, ack: false });

		expect(commandSpy).toHaveBeenCalledWith(handler, "duid1", "reset_consumable", "reset_sensor", stateId);
		expect(updateConsumablesSpy).toHaveBeenCalledTimes(1);
		expect(setResetTimeoutSpy).toHaveBeenCalledWith(stateId);
		expect(adapter.catchError).not.toHaveBeenCalled();
	});

	it("still resets the consumable button if updateConsumables fails", async () => {
		const { Roborock } = await import("../../src/main");
		const refreshError = new Error("timeout");
		const commandSpy = vi.fn().mockResolvedValue(undefined);
		const updateConsumablesSpy = vi.fn().mockRejectedValue(refreshError);
		const setResetTimeoutSpy = vi.fn();
		const catchErrorSpy = vi.fn();
		const handler = {
			protocolVersion: "1.0",
			updateConsumables: updateConsumablesSpy
		};
		const adapter = Object.assign(Object.create(Roborock.prototype), {
			deviceFeatureHandlers: new Map([["duid1", handler]]),
			requestsHandler: { command: commandSpy },
			setResetTimeout: setResetTimeoutSpy,
			rLog: vi.fn(),
			catchError: catchErrorSpy
		});

		const stateId = "roborock.0.Devices.duid1.resetConsumables.reset_sensor";
		await adapter.onStateChange(stateId, { val: true, ack: false });

		expect(commandSpy).toHaveBeenCalledWith(handler, "duid1", "reset_consumable", "reset_sensor", stateId);
		expect(updateConsumablesSpy).toHaveBeenCalledTimes(1);
		expect(catchErrorSpy).toHaveBeenCalledWith(refreshError, "updateConsumables", "duid1");
		expect(setResetTimeoutSpy).toHaveBeenCalledWith(stateId);
	});

	it("starts scene programs with the full cmd_ids payload resolved from app_get_program", async () => {
		const cmdIds = [
			{ id: 11, cmd_id: "sound", value: "code_mode_process_9" },
			{ id: 12, cmd_id: "arm_out" }
		];
		const sceneParam = JSON.stringify({
			action: {
				items: [{
					id: "scene-item-1",
					type: "CMD",
					entityId: "duid1",
					param: JSON.stringify({
						method: "app_start_program",
						params: JSON.stringify({ program_id: 7 })
					})
				}]
			}
		});
		const sendRequest = vi.fn().mockResolvedValue({ result: { program_id: 7, cmd_ids: cmdIds } });
		const commandSpy = vi.fn().mockResolvedValue(undefined);
		const { adapter, handler } = await createSceneAdapter(sceneParam, sendRequest, commandSpy);

		await adapter.executeSceneLocal("duid1", 23);
		await drainSceneQueue(adapter);

		expect(sendRequest).toHaveBeenCalledWith("duid1", "app_get_program", { program_id: 7 });
		expect(commandSpy).toHaveBeenCalledWith(handler, "duid1", "app_start_program", { cmd_ids: cmdIds });
	});

	it("uses complete scene cmd_ids directly when they are already present", async () => {
		const cmdIds = [
			{ id: 11, cmd_id: "sound", value: "code_mode_process_9" },
			{ id: 12, cmd_id: "arm_out" }
		];
		const sceneParam = JSON.stringify({
			action: {
				items: [{
					id: "scene-item-1",
					type: "CMD",
					entityId: "duid1",
					param: JSON.stringify({
						method: "app_start_program",
						params: { program_id: 7, cmd_ids: cmdIds }
					})
				}]
			}
		});
		const sendRequest = vi.fn().mockResolvedValue({ result: { program_id: 7, cmd_ids: [] } });
		const commandSpy = vi.fn().mockResolvedValue(undefined);
		const { adapter, handler } = await createSceneAdapter(sceneParam, sendRequest, commandSpy);

		await adapter.executeSceneLocal("duid1", 23);
		await drainSceneQueue(adapter);

		expect(sendRequest).not.toHaveBeenCalled();
		expect(commandSpy).toHaveBeenCalledWith(handler, "duid1", "app_start_program", { cmd_ids: cmdIds });
	});

	it("runs multi-step do_scenes_segments scene actions as single-task requests and waits between them", async () => {
		const tasks = [
			{ tid: "1780688479002", segs: [{ sid: 1 }], map_flag: 0, fan_power: 108, water_box_mode: 200, mop_mode: 303, repeat: 1 },
			{ tid: "1780688480859", segs: [{ sid: 2 }], map_flag: 0, fan_power: 108, water_box_mode: 200, mop_mode: 303, repeat: 2 },
			{ tid: "1780688482671", segs: [{ sid: 1 }], map_flag: 0, fan_power: 105, water_box_mode: 250, mop_mode: 303, repeat: 1 },
			{ tid: "1780688484498", segs: [{ sid: 2 }], map_flag: 0, fan_power: 105, water_box_mode: 250, mop_mode: 303, repeat: 2 }
		];
		const sceneParam = JSON.stringify({
			action: {
				items: tasks.map((task, index) => ({
					id: `scene-item-${index}`,
					type: "CMD",
					entityId: "duid1",
					param: JSON.stringify({
						method: "do_scenes_segments",
						params: { data: [task], source: 101 }
					})
				}))
			}
		});
		const sendRequest = vi.fn().mockResolvedValue({});
		const commandSpy = vi.fn().mockResolvedValue(undefined);
		const { adapter, handler } = await createSceneAdapter(sceneParam, sendRequest, commandSpy);
		const waitSpy = vi.spyOn(adapter as any, "waitForSceneSegmentReadyForNext").mockResolvedValue("ready");

		await adapter.executeSceneLocal("duid1", 23);
		await drainSceneQueue(adapter);

		expect(commandSpy).toHaveBeenCalledTimes(4);
		for (const [index, task] of tasks.entries()) {
			expect(commandSpy).toHaveBeenNthCalledWith(index + 1, handler, "duid1", "do_scenes_segments", {
				data: [task],
				source: 101
			});
		}
		expect(waitSpy).toHaveBeenCalledTimes(4);
		expect(sendRequest).not.toHaveBeenCalled();
	});

	it("splits multi-entry do_scenes_segments payloads before sending them to the robot", async () => {
		const tasks = [
			{ tid: "task-0", segs: [{ sid: 1 }] },
			{ tid: "task-1", segs: [{ sid: 2 }] }
		];
		const sceneParam = JSON.stringify({
			action: {
				items: [{
					id: "scene-item-1",
					type: "CMD",
					entityId: "duid1",
					param: JSON.stringify({
						method: "do_scenes_segments",
						params: {
							data: tasks,
							source: 101
						}
					})
				}]
			}
		});
		const sendRequest = vi.fn().mockResolvedValue({});
		const commandSpy = vi.fn().mockResolvedValue(undefined);
		const { adapter, handler } = await createSceneAdapter(sceneParam, sendRequest, commandSpy);
		const waitSpy = vi.spyOn(adapter as any, "waitForSceneSegmentReadyForNext").mockResolvedValue("ready");

		await adapter.executeSceneLocal("duid1", 23);
		await drainSceneQueue(adapter);

		expect(commandSpy).toHaveBeenCalledTimes(2);
		expect(commandSpy).toHaveBeenNthCalledWith(1, handler, "duid1", "do_scenes_segments", {
			data: [tasks[0]],
			source: 101
		});
		expect(commandSpy).toHaveBeenNthCalledWith(2, handler, "duid1", "do_scenes_segments", {
			data: [tasks[1]],
			source: 101
		});
		expect(waitSpy).toHaveBeenCalledTimes(2);
		expect(sendRequest).not.toHaveBeenCalled();
	});

	it("preserves do_scenes_segments metadata while sequencing scene actions", async () => {
		const sceneParam = JSON.stringify({
			action: {
				items: [101, 102].map((source, index) => ({
					id: `scene-item-${index}`,
					type: "CMD",
					entityId: "duid1",
					param: JSON.stringify({
						method: "do_scenes_segments",
						params: {
							data: [{ tid: `task-${index}`, segs: [{ sid: index + 1 }] }],
							source
						}
					})
				}))
			}
		});
		const sendRequest = vi.fn().mockResolvedValue({});
		const commandSpy = vi.fn().mockResolvedValue(undefined);
		const { adapter, handler } = await createSceneAdapter(sceneParam, sendRequest, commandSpy);
		const waitSpy = vi.spyOn(adapter as any, "waitForSceneSegmentReadyForNext").mockResolvedValue("ready");

		await adapter.executeSceneLocal("duid1", 23);
		await drainSceneQueue(adapter);

		expect(commandSpy).toHaveBeenCalledTimes(2);
		expect(commandSpy).toHaveBeenNthCalledWith(1, handler, "duid1", "do_scenes_segments", {
			data: [{ tid: "task-0", segs: [{ sid: 1 }] }],
			source: 101
		});
		expect(commandSpy).toHaveBeenNthCalledWith(2, handler, "duid1", "do_scenes_segments", {
			data: [{ tid: "task-1", segs: [{ sid: 2 }] }],
			source: 102
		});
		expect(waitSpy).toHaveBeenCalledTimes(2);
	});

	it("does not start scene programs with a raw program_id when cmd_ids cannot be resolved", async () => {
		const sceneParam = JSON.stringify({
			action: {
				items: [{
					id: "scene-item-1",
					type: "CMD",
					entityId: "duid1",
					param: JSON.stringify({
						method: "app_start_program",
						params: { program_id: 7 }
					})
				}]
			}
		});
		const sendRequest = vi.fn().mockResolvedValue({ result: { program_id: 7 } });
		const commandSpy = vi.fn().mockResolvedValue(undefined);
		const { adapter } = await createSceneAdapter(sceneParam, sendRequest, commandSpy);

		await adapter.executeSceneLocal("duid1", 23);
		await drainSceneQueue(adapter);

		expect(sendRequest).toHaveBeenCalledWith("duid1", "app_get_program", { program_id: 7 });
		expect(commandSpy).not.toHaveBeenCalled();
	});
});
