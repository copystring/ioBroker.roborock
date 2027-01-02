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
				ensureFolder: vi.fn().mockResolvedValue(undefined),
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

	function deferred<T>() {
		let resolve!: (value: T) => void;
		let reject!: (reason?: unknown) => void;
		const promise = new Promise<T>((resolvePromise, rejectPromise) => {
			resolve = resolvePromise;
			reject = rejectPromise;
		});
		return { promise, resolve, reject };
	}

	async function createResetCommandContext(options: {
		sendRequest?: ReturnType<typeof vi.fn>;
		requestManager?: { add: ReturnType<typeof vi.fn>; cancel: ReturnType<typeof vi.fn> };
		handlerPrototype?: object;
		getCommandParams?: ReturnType<typeof vi.fn>;
		updateConsumables?: ReturnType<typeof vi.fn>;
	} = {}) {
		const { Roborock } = await import("../../src/main");
		const { requestsHandler } = await import("../../src/lib/requestsHandler");
		const { V1VacuumFeatures } = await import("../../src/lib/features/vacuum/v1VacuumFeatures");
		const commandResultHandled = deferred<void>();
		const requestErrorHandled = deferred<void>();
		const catchError = vi.fn(() => requestErrorHandled.resolve());
		const requestAdapter = {
			getB01Variant: vi.fn().mockResolvedValue(undefined),
			getDeviceProtocolVersion: vi.fn().mockResolvedValue("1.0"),
			setTimeout: vi.fn((callback: () => void) => {
				callback();
				return 1;
			}),
			pendingRequests: new Map<number, unknown>(),
			errorMessage: (error: unknown) => error instanceof Error ? error.message : String(error),
			catchError,
			rLog: vi.fn()
		};
		const requestManager = options.requestManager ?? { add: vi.fn(), cancel: vi.fn() };
		const requests = Object.assign(Object.create(requestsHandler.prototype), {
			adapter: requestAdapter,
			globalManager: requestManager,
			mapManager: requestManager,
			b01MapManager: requestManager
		});
		if (options.sendRequest) requests.sendRequest = options.sendRequest;

		const adapter = Object.assign(Object.create(Roborock.prototype), {
			deviceFeatureHandlers: new Map(),
			requestsHandler: requests,
			setResetTimeout: vi.fn(),
			catchError,
			rLog: vi.fn()
		});
		const updateConsumables = options.updateConsumables ?? vi.fn().mockResolvedValue(undefined);
		const handler = Object.assign(Object.create(options.handlerPrototype ?? V1VacuumFeatures.prototype), {
			duid: "duid1",
			protocolVersion: "1.0",
			executeDeviceCommand: vi.fn().mockResolvedValue(false),
			getCommandParams: options.getCommandParams ?? vi.fn().mockResolvedValue(["sensor_dirty_time"]),
			updateConsumables,
			deps: { adapter }
		});
		const onCommandResult = handler.onCommandResult.bind(handler);
		handler.onCommandResult = async (requestedMethod: string, finalMethod: string, response: unknown, params?: unknown) => {
			try {
				await onCommandResult(requestedMethod, finalMethod, response, params);
			} finally {
				commandResultHandled.resolve();
			}
		};
		adapter.deviceFeatureHandlers.set("duid1", handler);

		return { adapter, handler, requests, requestManager, updateConsumables, commandResultHandled, requestErrorHandled, catchError };
	}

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

	it("waits for a successful reset response and resets the button before the refresh finishes", async () => {
		const commandResponse = deferred<unknown>();
		const refreshResponse = deferred<void>();
		const refreshStarted = deferred<void>();
		const commandDispatched = deferred<void>();
		const updateConsumables = vi.fn(() => {
			refreshStarted.resolve();
			return refreshResponse.promise;
		});
		const context = await createResetCommandContext({
			sendRequest: vi.fn(() => {
				commandDispatched.resolve();
				return commandResponse.promise;
			}),
			updateConsumables
		});
		const stateId = "roborock.0.Devices.duid1.resetConsumables.reset_sensor";
		const action = context.adapter.onStateChange(stateId, { val: true, ack: false });

		try {
			await commandDispatched.promise;
			await vi.waitFor(() => expect(context.adapter.setResetTimeout).toHaveBeenCalledWith(stateId));
			expect(context.updateConsumables).not.toHaveBeenCalled();

			commandResponse.resolve(["ok"]);
			await refreshStarted.promise;
			expect(context.updateConsumables).toHaveBeenCalledTimes(1);
			expect(context.adapter.setResetTimeout).toHaveBeenCalledTimes(1);
			refreshResponse.resolve();
			await context.commandResultHandled.promise;
			await action;
		} finally {
			commandResponse.resolve(["ok"]);
			refreshResponse.resolve();
			await action;
		}
	});

	it("refreshes B01 consumables after the mapped reset request is confirmed", async () => {
		const { B01BaseVacuumFeatures } = await import("../../src/lib/features/vacuum/b01/B01BaseVacuumFeatures");
		const commandResponse = deferred<unknown>();
		const sendRequest = vi.fn(() => commandResponse.promise);
		const context = await createResetCommandContext({
			sendRequest,
			handlerPrototype: B01BaseVacuumFeatures.prototype,
			getCommandParams: vi.fn().mockResolvedValue({
				method: "service.reset_consumable",
				params: { consumable: 4 }
			})
		});
		const stateId = "roborock.0.Devices.duid1.resetConsumables.reset_sensor";

		await context.adapter.onStateChange(stateId, { val: true, ack: false });
		expect(sendRequest).toHaveBeenCalledWith(
			"duid1",
			"service.reset_consumable",
			{ consumable: 4 },
			expect.objectContaining({ priority: 1 })
		);
		expect(context.updateConsumables).not.toHaveBeenCalled();

		commandResponse.resolve(["ok"]);
		await context.commandResultHandled.promise;

		expect(context.updateConsumables).toHaveBeenCalledTimes(1);
	});

	it("does not refresh consumables after a non-success reset response", async () => {
		const commandResponse = deferred<unknown>();
		const context = await createResetCommandContext({
			sendRequest: vi.fn(() => commandResponse.promise)
		});
		const stateId = "roborock.0.Devices.duid1.resetConsumables.reset_sensor";

		await context.adapter.onStateChange(stateId, { val: true, ack: false });
		expect(context.adapter.setResetTimeout).toHaveBeenCalledWith(stateId);
		commandResponse.resolve(["failed"]);
		await context.commandResultHandled.promise;

		expect(context.updateConsumables).not.toHaveBeenCalled();
		expect(context.adapter.setResetTimeout).toHaveBeenCalledTimes(1);
	});

	it("does not refresh consumables when the reset request fails", async () => {
		const commandResponse = deferred<unknown>();
		const context = await createResetCommandContext({
			sendRequest: vi.fn(() => commandResponse.promise)
		});
		const stateId = "roborock.0.Devices.duid1.resetConsumables.reset_sensor";

		await context.adapter.onStateChange(stateId, { val: true, ack: false });
		expect(context.adapter.setResetTimeout).toHaveBeenCalledWith(stateId);
		commandResponse.reject(new Error("offline"));
		await context.requestErrorHandled.promise;

		expect(context.updateConsumables).not.toHaveBeenCalled();
		expect(context.adapter.setResetTimeout).toHaveBeenCalledTimes(1);
	});

	it("keeps refresh failures in the existing updateConsumables error path", async () => {
		const commandResponse = deferred<unknown>();
		const refreshError = new Error("refresh failed");
		const updateConsumables = vi.fn().mockRejectedValue(refreshError);
		const context = await createResetCommandContext({
			sendRequest: vi.fn(() => commandResponse.promise),
			updateConsumables
		});
		const stateId = "roborock.0.Devices.duid1.resetConsumables.reset_sensor";

		await context.adapter.onStateChange(stateId, { val: true, ack: false });
		commandResponse.resolve(["ok"]);
		await context.commandResultHandled.promise;

		expect(context.updateConsumables).toHaveBeenCalledTimes(1);
		expect(context.catchError).toHaveBeenCalledWith(refreshError, "updateConsumables", "duid1");
		expect(context.adapter.setResetTimeout).toHaveBeenCalledTimes(1);
	});

	it("refreshes once after the retried reset command finally succeeds", async () => {
		const finalResponse = deferred<unknown>();
		const secondAttemptStarted = deferred<void>();
		const requestManager = {
			add: vi.fn()
				.mockResolvedValueOnce(["retry"])
				.mockImplementationOnce(() => {
					secondAttemptStarted.resolve();
					return finalResponse.promise;
				}),
			cancel: vi.fn()
		};
		const context = await createResetCommandContext({ requestManager });
		const stateId = "roborock.0.Devices.duid1.resetConsumables.reset_sensor";
		const action = context.adapter.onStateChange(stateId, { val: true, ack: false });

		try {
			await secondAttemptStarted.promise;
			await vi.waitFor(() => expect(context.adapter.setResetTimeout).toHaveBeenCalledWith(stateId));
			expect(context.updateConsumables).not.toHaveBeenCalled();
			finalResponse.resolve(["ok"]);
			await context.commandResultHandled.promise;
			expect(context.updateConsumables).toHaveBeenCalledTimes(1);
			expect(requestManager.add).toHaveBeenCalledTimes(2);
			await action;
		} finally {
			finalResponse.resolve(["ok"]);
			await action;
		}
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
