// src/lib/DeviceManager.ts

import type { Roborock } from "../main";
import type { Device } from "./httpApi";
// Import BaseDeviceFeatures value
import { BaseDeviceFeatures, FeatureDependencies } from "./features/baseDeviceFeatures";
import { FallbackBaseFeatures, FallbackVacuumFeatures } from "./features/fallbackFeatures";
import { DEFAULT_PROFILE, VacuumProfile, V1VacuumFeatures } from "./features/vacuum/v1VacuumFeatures";

import { ProductHelper } from "./productHelper";
import { Feature } from "./features/features.enum";
import { getB01VariantFromModel } from "./b01Variant";
import { isB01ParkedState } from "./map/b01/B01StateSemantics";
import { getZeoOneAliasStates, getZeoOneDpMetadata } from "./zeoOneStateMetadata";
import { parseZeoOnePackedProgram, ZEO_ONE_BOOLEAN_STATES, ZEO_ONE_DRYING_MODES, ZEO_ONE_NUMERIC_STATES, ZEO_ONE_STATUS_LABELS } from "./zeoOneStatusLabels";

// Import indices to trigger decorators
import "./features/vacuum/index";
import "./features/washer/ZeoOneFeatures";

import { Q7VacuumFeatures } from "./features/vacuum/b01/Q7VacuumFeatures";
import { Q10VacuumFeatures } from "./features/vacuum/b01/Q10VacuumFeatures";
import type { FramePosition } from "./frameOrder";
function createFeaturesForModel(adapter: Roborock, device: Device, robotModel: string, productCategory: string | null, protocolVersion: string | null): BaseDeviceFeatures {
	const { duid, pv } = device;
	const dependencies: FeatureDependencies = {
		advertisedPv: pv,
		adapter: adapter,
		config: adapter.config,
		http_api: adapter.http_api,
		ensureState: adapter.ensureState.bind(adapter),
		setFolderNotExistsAsync: adapter.setFolderNotExistsAsync.bind(adapter),
		setFolderNameAsync: adapter.setFolderNameAsync.bind(adapter),
		log: adapter.log,
	};

	// dynamic profile creation
	let dynamicProfile: VacuumProfile = DEFAULT_PROFILE;
	const productInfo = adapter.http_api.productInfo;
	if (productInfo) {
		const fanMappings = ProductHelper.getStateDefinitions(productInfo, robotModel, "fan_power");
		const mopMappings = ProductHelper.getStateDefinitions(productInfo, robotModel, "mop_mode");
		const waterMappings = ProductHelper.getStateDefinitions(productInfo, robotModel, "water_box_mode");
		const errorMappings = ProductHelper.getStateDefinitions(productInfo, robotModel, "error");
		const stateMappings = ProductHelper.getStateDefinitions(productInfo, robotModel, "state");

		if (Object.keys(fanMappings).length > 0 || Object.keys(mopMappings).length > 0 || Object.keys(waterMappings).length > 0 || Object.keys(errorMappings).length > 0 || Object.keys(stateMappings).length > 0) {
			dynamicProfile = {
				...DEFAULT_PROFILE,
				mappings: {
					fan_power: Object.keys(fanMappings).length > 0 ? fanMappings : DEFAULT_PROFILE.mappings.fan_power,
					mop_mode: Object.keys(mopMappings).length > 0 ? mopMappings : DEFAULT_PROFILE.mappings.mop_mode,
					water_box_mode: Object.keys(waterMappings).length > 0 ? waterMappings : DEFAULT_PROFILE.mappings.water_box_mode,
					error_code: Object.keys(errorMappings).length > 0 ? errorMappings : undefined,
					state: Object.keys(stateMappings).length > 0 ? stateMappings : undefined,
				}
			};
		}
	}

	// B01 Detection: Prioritize Protocol Version over Registered Model Class
	// This ensures that B01 devices always get the B01 feature handler, even if they share a model ID with a V1 device.
	if (protocolVersion === "B01") {
		const b01Variant = getB01VariantFromModel(robotModel);
		const HandlerClass = b01Variant === "Q10" ? Q10VacuumFeatures : Q7VacuumFeatures;
		const handler = new HandlerClass(dependencies, duid, robotModel, { staticFeatures: [] }, dynamicProfile);
		handler.protocolVersion = protocolVersion;
		return handler;
	}

	// Get registered model class (optional: only for model-specific overrides)
	const ModelClass = BaseDeviceFeatures.getRegisteredModelClass(robotModel);

	if (ModelClass) {
		// Specific model class registered – use it (e.g. custom profile/features)
		const handler = new ModelClass(dependencies, duid);
		handler.protocolVersion = protocolVersion;
		return handler;
	}

	// No model-specific class: auto-detect by category. Log once so users report unknown models for full support.
	const isVacuum = productCategory === "robot.vacuum.cleaner" || productCategory === "roborock.vacuum";
	if (isVacuum) {
		adapter.rLog("System", duid, "Info", undefined, undefined, `Model "${robotModel}" is not explicitly supported yet; using auto-detected vacuum features. If something is missing or wrong, please report your model (e.g. via GitHub Issues) so we can add full support with correct parameters.`, "info");
		const deducedFeatures = productInfo ? ProductHelper.deduceFeatures(productInfo, robotModel) : new Set<Feature>();
		const handler = new FallbackVacuumFeatures(dependencies, duid, robotModel, dynamicProfile, {
			staticFeatures: Array.from(deducedFeatures),
			autoDetected: true
		});
		handler.protocolVersion = protocolVersion;
		return handler;
	}

	// Unknown category: warn and use generic fallback
	adapter.rLog("System", duid, "Warn", undefined, undefined, `Model "${robotModel}" (Category: ${productCategory}) not registered. Using fallback (Protocol: ${protocolVersion || "Unknown"}).`, "warn");
	const handler = new FallbackBaseFeatures(dependencies, duid, robotModel);
	handler.protocolVersion = protocolVersion;
	return handler;
}

export class DeviceManager {
	private static readonly ZEO_ONE_MODEL = "roborock.wm.a102";
	private readonly zeoOneLocations = new Map<string, string>();
	private adapter: Roborock;
	private static readonly HOME_DATA_DEVICE_STATUS_MAP: Record<string, string> = {
		"122": "battery",
	};
	private static readonly HOME_DATA_CONSUMABLE_MAP: Record<string, string> = {
		"125": "main_brush_life",
		"126": "side_brush_life",
		"127": "filter_life",
	};
	private static readonly Q7_HOME_DATA_CONSUMABLE_MAP: Record<string, string> = {
		// Q7 HomeData consumables are stale/incomplete and can overwrite the
		// live prop.get values. Q7 consumables must come from B01 prop.get.
	};
	// Interval handle
	private mainUpdateInterval: ioBroker.Interval | undefined = undefined;
	private pollingDevices = new Set<string>();
	public deviceFeatureHandlers = new Map<string, BaseDeviceFeatures>();

	constructor(adapter: Roborock) {
		this.adapter = adapter;
	}

	private getHomeDataConsumableMap(handler: BaseDeviceFeatures): Record<string, string> {
		return (handler as unknown as { b01Variant?: string }).b01Variant === "Q7"
			? DeviceManager.Q7_HOME_DATA_CONSUMABLE_MAP
			: DeviceManager.HOME_DATA_CONSUMABLE_MAP;
	}

	/**
	 * Initializes devices from HTTP API.
	 */
	public async initializeDevices(): Promise<void> {
		const devices = this.adapter.http_api.getDevices();

		this.adapter.rLog("System", null, "Info", undefined, undefined, `Initializing data for ${devices.length} devices...`, "info");

		const initPromises: Promise<void>[] = [];
		const cleanSummaryHandlers: BaseDeviceFeatures[] = [];

		for (const device of devices) {
			const duid = device.duid;

			const initTask = async () => {
				try {
					const model = this.adapter.http_api.getRobotModel(duid);
					const category = this.adapter.http_api.getProductCategory(duid);
					// Ensure model exists
					if (!model) {
						this.adapter.rLog("System", duid, "Warn", undefined, undefined, "Could not find model. Skipping init.", "warn");
						return;
					}

					const version = await this.adapter.getDeviceProtocolVersion(duid);
					const handler = createFeaturesForModel(this.adapter, device, model, category, version);

					// Store handler and initialize
					this.deviceFeatureHandlers.set(duid, handler);

					await this.adapter.extendObject(`Devices.${duid}`, {
						type: "device",
						common: {
							name: device.name || duid, // Use cloud name or DUID
							// Link online status
							statusStates: {
								onlineId: `${this.adapter.namespace}.Devices.${duid}.deviceInfo.online`,
							},
						},
						native: {
							duid: duid,
							model: model,
							category: category,
						},
					});

					await this.adapter.updateDeviceInfo(duid, devices);
					await this.updateHomeDataDeviceStatus(duid, devices);

					// Apply static features
					await handler.initialize(device.online);

					if (device.online) {
						// Fire cleaning summary (background)
						cleanSummaryHandlers.push(handler);
					}
				} catch (error: unknown) {
					this.adapter.rLog("System", duid, "Warn", undefined, undefined, `Failed initial poll: ${this.adapter.errorMessage(error)}`, "warn");
				}
			};
			initPromises.push(initTask());
		}

		await Promise.all(initPromises);
		const deviceSummaries: string[] = [];
		for (const [duid, handler] of this.deviceFeatureHandlers) {
			const model = (handler as any).robotModel || "Unknown";
			const version = (handler as any).protocolVersion || "Unknown";
			deviceSummaries.push(`${duid} (${model}, ${version})`);
		}
		this.adapter.rLog("System", null, "Info", undefined, undefined, `Initialization complete for ${this.deviceFeatureHandlers.size} devices: [${deviceSummaries.join(", ")}]`, "info");

		// Fire cleaning summary (background)
		for (const handler of cleanSummaryHandlers) {
			handler.updateCleanSummary().catch((e: unknown) => {
				this.adapter.rLog("System", (handler as any).duid, "Warn", undefined, undefined, `Background summary update failed: ${this.adapter.errorMessage(e)}`, "warn");
			});
		}

		// Cleanup orphaned devices (non-blocking)
		this.cleanupOrphanedDevices(devices.map((d) => d.duid)).catch((e: unknown) => {
			this.adapter.rLog("System", null, "Warn", undefined, undefined, `Device cleanup failed: ${this.adapter.errorMessage(e)}`, "warn");
		});
	}
	/**
	 * Removes orphaned device folders.
	 */
	private async cleanupOrphanedDevices(activeDuids: string[]): Promise<void> {
		const activeDuidSet = new Set(activeDuids);
		const namespace = this.adapter.namespace;

		try {
			// Get all device objects (more efficient than getting all objects)
			const devices = await this.adapter.getDevicesAsync();
			const deviceFolders = devices.map((obj) => obj._id).filter((id) => id.startsWith(`${namespace}.Devices.`) && id.split(".").length === 4);

			// Safety guard: NEVER delete all devices at once.
			// This covers the case where the cloud returns an empty list incorrectly.
			if (activeDuids.length === 0 && deviceFolders.length > 0) {
				this.adapter.rLog("System", null, "Warn", undefined, undefined, "Cleanup of orphaned devices blocked: API returned 0 devices, but local states exist. Mass deletion prevented.", "warn");
				return;
			}

			for (const folderId of deviceFolders) {
				const duid = folderId.split(".").pop();
				if (duid && !activeDuidSet.has(duid)) {
					this.adapter.rLog("System", duid, "Info", undefined, undefined, `Deleting orphaned device folder: ${folderId}`, "info");
					await this.adapter.delObjectAsync(folderId, { recursive: true });
				}
			}
		} catch (error: unknown) {
			this.adapter.rLog("System", null, "Error", undefined, undefined, `Failed to cleanup orphaned devices: ${this.adapter.errorMessage(error)}`, "error");
		}
	}

	// Track previous state
	private lastStateCode = new Map<string, number>();
	private skipPollUntilNextHomeData = new Set<string>(); // cleared each slow tick
	private requestedPolls = new Set<string>(); // devices that reported a new state themselves

	/**
	 * Get current state code. V1 uses deviceStatus.state, B01 uses deviceStatus.status.
	 */
	private async getDeviceState(duid: string): Promise<number> {
		const [state, status] = await Promise.all([
			this.adapter.getStateAsync(`Devices.${duid}.deviceStatus.state`),
			this.adapter.getStateAsync(`Devices.${duid}.deviceStatus.status`),
		]);
		const val = (state?.val != null ? state.val : status?.val) ?? 0;
		return Number(val);
	}

	/**
	 * Check if robot is active.
	 */
	private isActiveState(stateCode: number): boolean {
		const activeStates = [
			5, // Cleaning
			6, // Returning Dock
			7, // Manual Mode
			11, // Spot Cleaning
			15, // Docking
			16, // Go To
			17, // Zone Clean
			18, // Room Clean
			22, // Emptying dust container
			23, // Washing the mop
			26, // Going to wash the mop
			29, // Mapping
		];
		return activeStates.includes(stateCode);
	}

	/** Parked/docked: fetch history only then (cloud has new record). 4 = docked, 8 = Charging, 100 = Fully Charged. */
	private isParkedState(stateCode: number): boolean {
		return isB01ParkedState(stateCode);
	}

	/**
	 * Handles a state that the device reports by itself. A new state is polled on the next tick instead
	 * of the next slow tick, because the push does not contain the other status values. The state itself
	 * is written at once if the handler can tell that it is newer than the last known one.
	 */
	public async handlePushedState(duid: string, stateCode: number, frame: FramePosition): Promise<void> {
		const handler = this.deviceFeatureHandlers.get(duid);
		const verdict = handler?.acceptPushedState?.(frame) ?? "unclear";
		if (verdict === "duplicate") return;
		this.skipPollUntilNextHomeData.delete(duid); // the device is reachable again
		if (verdict === "older") return; // checked with the next poll, see needsStatusCheck

		if (this.lastStateCode.get(duid) !== stateCode) this.requestedPolls.add(duid);
		if (verdict === "newer") {
			await handler?.writeState(stateCode).catch((e: unknown) => this.adapter.catchError(e, "handlePushedState", duid));
		}
	}

	public resetStatusSync(): void {
		for (const handler of this.deviceFeatureHandlers.values()) {
			if (handler instanceof V1VacuumFeatures) handler.statusSync?.reset();
		}
	}

	/** Starts polling. updateInterval (UI) drives everything except TCP; TCP keepalive is fixed 30s. */
	public startPolling(): void {
		if (this.mainUpdateInterval) return;
		const mainPollInterval = this.adapter.config.updateInterval; // e.g. 60s

		this.adapter.rLog("System", null, "Info", undefined, undefined, `Starting main poll (every ${mainPollInterval}s). Heavy data updates only after activity finishes.`, "info");

		let mainUpdateCount = mainPollInterval; // Slow loop counter
		let fetchingHomeData = false;

		const interval = this.adapter.setInterval(async () => {
			if (fetchingHomeData) return;
			mainUpdateCount++;

			const isSlowTick = mainUpdateCount >= mainPollInterval;

			if (isSlowTick) {
				mainUpdateCount = 0;
				this.skipPollUntilNextHomeData.clear();
				this.adapter.rLog("System", null, "Debug", undefined, undefined, "Running scheduled main device update...", "debug");
				fetchingHomeData = true;
				try {
					await this.adapter.http_api.updateHomeData();
				} catch (error) {
					this.adapter.catchError(error, "updateHomeData");
					return;
				} finally {
					fetchingHomeData = false;
				}
				if (this.mainUpdateInterval !== interval) return;
				void this.adapter.local_api?.refreshStaleLocalEndpoints?.("slow poll")?.catch((e: unknown) => {
					this.adapter.rLog("TCP", null, "Debug", undefined, undefined, `Scheduled local endpoint refresh failed: ${this.adapter.errorMessage(e)}`, "debug");
				});
			}

			const cloudDevices = this.adapter.http_api.getDevices();
			for (const device of cloudDevices) {
				const duid = device.duid;
				if (this.skipPollUntilNextHomeData.has(duid)) continue;

				const handler = this.deviceFeatureHandlers.get(duid);
				if (!handler) continue;

				const lastState = this.lastStateCode.get(duid) || 0;
				const isActive = this.isActiveState(lastState);
				const isFastTick = (mainUpdateCount % 2 === 0);
				const isRequested = this.requestedPolls.has(duid) || handler.needsStatusCheck?.();
				const sync = handler instanceof V1VacuumFeatures ? handler.statusSync : undefined;
				const now = Date.now();
				if (sync && device.online && this.adapter.mqtt_api?.isConnected()) void sync.tick(now);
				const fastPoll = isActive && isFastTick;
				const shouldPoll = isSlowTick || isRequested || (sync?.pollDue(now, fastPoll) ?? fastPoll);

				if (!shouldPoll) continue;

				try {
					if (isSlowTick) {
						await this.adapter.updateDeviceInfo(duid, cloudDevices);
						await this.updateHomeDataDeviceStatus(duid, cloudDevices);
					}
					// A push proves that the device is online, the cloud data may be up to one slow tick old.
					if (!device.online && !isRequested) continue;
					const version = await this.adapter.getDeviceProtocolVersion(duid);
					if (this.pollingDevices.has(duid)) {
						this.adapter.rLog("System", duid, "Debug", version, undefined, "Skipping poll because previous poll is still running.", "debug");
						continue;
					}

					this.requestedPolls.delete(duid);
					this.pollingDevices.add(duid);
					try {
						switch (version) {
							case "B01":
								await this.pollB01Device(handler, duid);
								break;
							case "A01":
								await this.pollA01Device(handler, duid);
								break;
							case "L01":
							case "1.0":
								await this.pollV1Device(handler, duid);
								break;
							default:
								this.adapter.rLog("System", duid, "Warn", version, undefined, "Unknown protocol version. Skipping poll.", "warn");
						}
					} finally {
						this.pollingDevices.delete(duid);
					}
				} catch (error: unknown) {
					this.adapter.catchError(error, "mainUpdateInterval", duid);
					this.skipPollUntilNextHomeData.add(duid);
				}
			}
		}, 1000); // 1s ticker
		this.mainUpdateInterval = interval;
	}

	/** On state change: history only when parked (4/8/100) or idle→parked (3→4); else only map. */
	public async onDeviceStateChange(duid: string, newStateVal: number): Promise<void> {
		const handler = this.deviceFeatureHandlers.get(duid);
		if (!handler) return;

		const oldVal = this.lastStateCode.get(duid) ?? 0;
		const wasActive = this.isActiveState(oldVal);
		const isActive = this.isActiveState(newStateVal);
		const isParked = this.isParkedState(newStateVal);
		const wasIdle = oldVal === 3;
		this.lastStateCode.set(duid, newStateVal);

		if (wasActive && !isActive) {
			const version = (handler as any).protocolVersion || "?";
			if (isParked) {
				this.adapter.rLog("System", duid, "Info", version, undefined, `Activity finished (State ${oldVal} -> ${newStateVal}). Fetching history + map...`, "info");
				await handler.updateMap();
				await handler.updateCleanSummary().catch((e: unknown) => this.adapter.catchError(e, "updateCleanSummary", duid));
			} else {
				this.adapter.rLog("System", duid, "Info", version, undefined, `Activity finished (State ${oldVal} -> ${newStateVal}). Fetching map...`, "info");
				await handler.updateMap();
			}
		} else if (wasIdle && isParked) {
			const version = (handler as any).protocolVersion || "?";
			this.adapter.rLog("System", duid, "Info", version, undefined, `Idle -> Parked (State ${oldVal} -> ${newStateVal}). Fetching history + map...`, "info");
			await handler.updateMap();
			await handler.updateCleanSummary().catch((e: unknown) => this.adapter.catchError(e, "updateCleanSummary", duid));
		}
	}

	/**
	 * Polling logic for B01 devices.
	 */
	private async pollB01Device(handler: BaseDeviceFeatures, duid: string): Promise<void> {
		await handler.updateStatus();
		const currentState = await this.getDeviceState(duid);
		const lastState = this.lastStateCode.get(duid) || 0;
		const isActive = this.isActiveState(currentState);
		const wasActive = this.isActiveState(lastState);

		if (isActive) {
			await handler.updateMap();
		}

		if (wasActive && !isActive) {
			const isParked = this.isParkedState(currentState);
			if (isParked) {
				this.adapter.rLog("System", duid, "Info", "B01", undefined, `Activity finished (State ${lastState} -> ${currentState}). Fetching history + map...`, "info");
				await handler.updateMap();
				await handler.updateCleanSummary().catch((e: unknown) => this.adapter.catchError(e, "updateCleanSummary", duid));
			} else {
				this.adapter.rLog("System", duid, "Info", "B01", undefined, `Activity finished (State ${lastState} -> ${currentState}). Fetching map...`, "info");
				await handler.updateMap();
			}
		} else if (lastState === 3 && this.isParkedState(currentState)) {
			this.adapter.rLog("System", duid, "Info", "B01", undefined, `Idle -> Parked (State ${lastState} -> ${currentState}). Fetching history + map...`, "info");
			await handler.updateMap();
			await handler.updateCleanSummary().catch((e: unknown) => this.adapter.catchError(e, "updateCleanSummary", duid));
		}

		this.lastStateCode.set(duid, currentState);
	}

	/**
	 * Polling logic for A01 devices.
	 */
	private async pollA01Device(handler: BaseDeviceFeatures, duid: string): Promise<void> {
		await handler.updateStatus();
		const currentState = await this.getDeviceState(duid);
		const lastState = this.lastStateCode.get(duid) || 0;
		const isActive = this.isActiveState(currentState);
		const wasActive = this.isActiveState(lastState);

		if (isActive) {
			await handler.updateMap();
		}

		if (wasActive && !isActive) {
			const isParked = this.isParkedState(currentState);
			if (isParked) {
				this.adapter.rLog("System", duid, "Info", "A01", undefined, `Activity finished (State ${lastState} -> ${currentState}). Fetching history + map...`, "info");
				await handler.updateMap();
				await handler.updateCleanSummary().catch((e: unknown) => this.adapter.catchError(e, "updateCleanSummary", duid));
			} else {
				this.adapter.rLog("System", duid, "Info", "A01", undefined, `Activity finished (State ${lastState} -> ${currentState}). Fetching map...`, "info");
				await handler.updateMap();
			}
		} else if (lastState === 3 && this.isParkedState(currentState)) {
			this.adapter.rLog("System", duid, "Info", "A01", undefined, `Idle -> Parked (State ${lastState} -> ${currentState}). Fetching history + map...`, "info");
			await handler.updateMap();
			await handler.updateCleanSummary().catch((e: unknown) => this.adapter.catchError(e, "updateCleanSummary", duid));
		}

		this.lastStateCode.set(duid, currentState);
	}

	/**
	 * Polling logic for V1 (Legacy) devices.
	 */
	private async pollV1Device(handler: BaseDeviceFeatures, duid: string): Promise<void> {
		await handler.updateStatus();
		const currentState = await this.getDeviceState(duid);
		const lastState = this.lastStateCode.get(duid) || 0;
		const isActive = this.isActiveState(currentState);
		const wasActive = this.isActiveState(lastState);

		if (isActive) {
			await handler.updateMap();
		}

		if (wasActive && !isActive) {
			const isParked = this.isParkedState(currentState);
			if (isParked) {
				this.adapter.rLog("System", duid, "Info", "1.0", undefined, `Activity finished (State ${lastState} -> ${currentState}). Fetching history + map...`, "info");
				await handler.updateMap();
				await handler.updateCleanSummary().catch((e: unknown) => this.adapter.catchError(e, "updateCleanSummary", duid));
			} else {
				this.adapter.rLog("System", duid, "Info", "1.0", undefined, `Activity finished (State ${lastState} -> ${currentState}). Fetching map...`, "info");
				await handler.updateMap();
			}
		} else if (lastState === 3 && this.isParkedState(currentState)) {
			this.adapter.rLog("System", duid, "Info", "1.0", undefined, `Idle -> Parked (State ${lastState} -> ${currentState}). Fetching history + map...`, "info");
			await handler.updateMap();
			await handler.updateCleanSummary().catch((e: unknown) => this.adapter.catchError(e, "updateCleanSummary", duid));
		}

		// A state pushed during the poll is newer than currentState and must stay.
		if ((this.lastStateCode.get(duid) || 0) === lastState) this.lastStateCode.set(duid, currentState);
	}

	/**
	 * Stops polling.
	 */
	public stopPolling(): void {
		this.resetStatusSync();
		if (this.mainUpdateInterval) {
			// Cast to any for ioBroker interval
			this.adapter.clearInterval(this.mainUpdateInterval as any);
			this.mainUpdateInterval = undefined;
		}
	}
	/**
	 * Fetches non-status data.
	 */
	public async updateDeviceData(handler: BaseDeviceFeatures, duid: string): Promise<void> {
		await Promise.all([
			handler.updateFirmwareFeatures(),
			handler.updateMultiMapsList(),
			handler.updateRoomMapping(),
			handler.updateConsumables(),
			handler.updateTimers(),
			handler.updateNetworkInfo(),
		]);

		await this.adapter.checkForNewFirmware(duid);

		// Model-specific requests
		await handler.updateExtraStatus();
	}

	/** Shared raw-state schema for HomeData and MQTT, so neither source resets labels. */
	public getRawDeviceStatusCommon(duid: string, dp: string, type: ioBroker.CommonType, status: Record<string, unknown> = {}): Partial<ioBroker.StateCommon> {
		const base = { name: dp, type, read: true, write: false };
		if (this.adapter.http_api.getRobotModel?.(duid) !== DeviceManager.ZEO_ONE_MODEL) return base;
		if ("10005" in status) {
			let info = status["10005"];
			if (typeof info === "string") {
				try {
					info = JSON.parse(info);
				} catch {
					info = undefined;
				}
			}
			const location = (info as { oba?: { location?: unknown } } | undefined)?.oba?.location;
			if (typeof location === "string") this.zeoOneLocations.set(duid, location);
			else this.zeoOneLocations.delete(duid);
		}
		return { ...base, ...getZeoOneDpMetadata(dp, this.adapter.language, this.zeoOneLocations.get(duid)) };
	}

	/**
	 * Applies all scalar device.status values from cloud HomeData.
	 *
	 * HomeData is the only status source for some product categories. Preserve its
	 * raw keys under deviceStatus so unknown devices do not silently lose values;
	 * named device and consumable states remain supplemental compatibility aliases.
	 */
	public async updateHomeDataDeviceStatus(duid: string, devices = this.adapter.http_api.getDevices()): Promise<void> {
		const handler = this.deviceFeatureHandlers.get(duid);
		if (!handler) return;

		const device = devices.find((d) => d.duid === duid);
		if (!device?.deviceStatus) return;
		const status = device.deviceStatus as Record<string, unknown>;
		const statusPath = `Devices.${duid}.deviceStatus`;

		await this.adapter.setFolderNotExistsAsync(statusPath);

		for (const [attribute, value] of Object.entries(status)) {
			if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
				const path = `${statusPath}.${attribute}`;
				const type: ioBroker.CommonType = typeof value === "string" ? "string" : typeof value === "number" ? "number" : "boolean";
				await this.adapter.ensureState(path, this.getRawDeviceStatusCommon(duid, attribute, type, status));
				await this.adapter.setStateChanged(path, { val: value, ack: true });
			}

			const statusName = DeviceManager.HOME_DATA_DEVICE_STATUS_MAP[attribute];
			if (statusName) {
				if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 100) continue;
				const common = handler.getCommonDeviceStates(statusName);

				await this.adapter.ensureState(`${statusPath}.${statusName}`, common || {});
				await this.adapter.setStateChanged(`${statusPath}.${statusName}`, { val: value, ack: true });
				continue;
			}

			const mappedName = this.getHomeDataConsumableMap(handler)[attribute];
			if (!mappedName) continue;

			if (typeof value !== "number" || !Number.isInteger(value)) continue;
			if (value < 0 || value > 100) continue;

			const common = handler.getCommonConsumable(mappedName);

			await this.adapter.ensureState(`Devices.${duid}.consumables.${mappedName}`, common || {});
			await this.adapter.setStateChanged(`Devices.${duid}.consumables.${mappedName}`, { val: value, ack: true });
		}

		await this.updateZeoOneStatus(duid, status);
	}

	/**
	 * Apply Zeo One read-only interpretations from either HomeData or A01.
	 * Raw numeric DP states are written by the source path before this method.
	 */
	public async updateZeoOneStatus(duid: string, status: Record<string, unknown>): Promise<void> {
		if (this.adapter.http_api.getRobotModel?.(duid) !== DeviceManager.ZEO_ONE_MODEL) return;

		const statusPath = `Devices.${duid}.deviceStatus`;
		for (const [dp, { alias, values }] of Object.entries(ZEO_ONE_STATUS_LABELS)) {
			if (!(dp in status)) continue;
			const value = status[dp];
			const numeric = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
			const label = typeof numeric === "number" && Number.isSafeInteger(numeric)
				? values[numeric] ?? `Unknown (${numeric})`
				: null;
			const path = `${statusPath}.${alias}`;
			const metadata = this.getRawDeviceStatusCommon(duid, dp, "number", status);
			await this.adapter.ensureState(path, { name: metadata.name, states: getZeoOneAliasStates(metadata, values), type: "string", read: true, write: false });
			await this.adapter.setStateChanged(path, { val: label, ack: true });
		}

		for (const [dp, { alias, unit, values, max }] of Object.entries(ZEO_ONE_NUMERIC_STATES)) {
			if (!(dp in status)) continue;
			const raw = status[dp];
			const numeric = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : raw;
			const valid = typeof numeric === "number" && Number.isSafeInteger(numeric) && numeric >= 0;
			const value = valid && (max === undefined || numeric <= max)
				? values ? values[numeric] ?? null : numeric
				: null;
			const path = `${statusPath}.${alias}`;
			const metadata = this.getRawDeviceStatusCommon(duid, dp, "number", status);
			await this.adapter.ensureState(path, { name: metadata.name, states: values ? getZeoOneAliasStates(metadata, values) : metadata.states, type: "number", unit, read: true, write: false });
			await this.adapter.setStateChanged(path, { val: value, ack: true });
		}

		for (const [dp, alias] of Object.entries(ZEO_ONE_BOOLEAN_STATES)) {
			if (!(dp in status)) continue;
			const raw = status[dp];
			const value = raw === 0 || raw === "0" ? false : raw === 1 || raw === "1" ? true : null;
			const path = `${statusPath}.${alias}`;
			const metadata = this.getRawDeviceStatusCommon(duid, dp, "number", status);
			await this.adapter.ensureState(path, { name: metadata.name, states: getZeoOneAliasStates(metadata, { 0: false, 1: true }), type: "boolean", read: true, write: false });
			await this.adapter.setStateChanged(path, { val: value, ack: true });
		}

		if ("210" in status) {
			const raw = status["210"];
			const numeric = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : raw;
			const value = typeof numeric === "number" && Number.isSafeInteger(numeric) ? ZEO_ONE_DRYING_MODES[numeric] ?? null : null;
			const path = `${statusPath}.drying_mode_name`;
			const metadata = this.getRawDeviceStatusCommon(duid, "210", "number", status);
			await this.adapter.ensureState(path, { name: metadata.name, states: getZeoOneAliasStates(metadata, ZEO_ONE_DRYING_MODES), type: "string", read: true, write: false });
			await this.adapter.setStateChanged(path, { val: value, ack: true });
		}

		await this.updateZeoOneCustomProgram(duid, status, statusPath);
	}

	/**
	 * Decode Zeo One DP 222. Only use DP 239 when it arrived with DP 222,
	 * so an old time cannot be attributed to a new program.
	 */
	private async updateZeoOneCustomProgram(duid: string, status: Record<string, unknown>, statusPath: string): Promise<void> {
		if (!("222" in status)) return;
		const rawProgram = parseZeoOnePackedProgram(status["222"]);
		if (rawProgram === undefined) return;

		const timeValue = status["239"];
		const rawTotalTime = typeof timeValue === "string" && /^\d+$/.test(timeValue) ? Number(timeValue) : timeValue;
		const totalTime = typeof rawTotalTime === "number" && Number.isSafeInteger(rawTotalTime) && rawTotalTime >= 0
			? rawTotalTime
			: undefined;
		const program = rawProgram & 0xff;
		const mode = (rawProgram & 0x300) >> 8;
		const temperatureLevel = (rawProgram & 0x1c00) >> 10;
		const rinse = (rawProgram & 0xe000) >> 13;
		const spinLevel = (rawProgram & 0x70000) >> 16;
		const dryingMode = (rawProgram & 0x380000) >> 19;
		const soakLevel = (rawProgram & 0x1c00000) >> 22;
		const dryCareMode = (rawProgram & 0xe000000) >> 25;
		const customProgramPath = `${statusPath}.custom_program`;

		const localized = (en: string, de: string): string | ioBroker.StringOrTranslated => ({ en, de });
		const valueText = (en: string, de: string): string => this.adapter.language?.toLowerCase().startsWith("de") ? de : en;
		const programNames: Record<number, { en: string; de: string }> = {
			2: { en: "Quick", de: "Schnell" },
			23: { en: "Cotton/Linen", de: "Baumwolle" },
		};
		const pluginProgramName = ZEO_ONE_STATUS_LABELS["205"].values[program];
		const programName = programNames[program] ?? {
			en: pluginProgramName ?? `Program ${program}`,
			de: pluginProgramName ?? `Programm ${program}`,
		};
		const temperatureByLevel: Record<number, number> = { 1: 0, 2: 30, 3: 40, 4: 60, 5: 90, 6: 20 };
		const temperature = temperatureByLevel[temperatureLevel];
		const spinByLevel: Record<number, number> = { 1: 0, 2: 400, 3: 600, 4: 800, 5: 1000, 6: 1200, 7: 1400 };
		const soakByLevel: Record<number, number> = { 0: 0, 1: 5, 2: 10, 3: 15, 4: 20 };
		const dryingDegreeByMode: Record<number, number> = { 0: 0, 1: 2, 2: 1, 3: 3 };

		await this.adapter.setFolderNotExistsAsync(customProgramPath);
		const states: Array<{ id: string; common: Partial<ioBroker.StateCommon>; value: ioBroker.StateValue }> = [
			{
				id: "program",
				common: { name: localized("Custom program", "Benutzerdefiniertes Programm"), type: "number", read: true, write: false },
				value: program,
			},
			{
				id: "program_name",
				common: { name: localized("Custom program name", "Name des benutzerdefinierten Programms"), type: "string", read: true, write: false },
				value: valueText(programName.en, programName.de),
			},
			{
				id: "mode",
				common: {
					name: localized("Mode", "Modus"), type: "number", read: true, write: false,
					states: { 1: valueText("Wash", "Waschen"), 2: valueText("Wash and dry", "Waschen und Trocknen"), 3: valueText("Dry", "Trocknen") },
				},
				value: mode,
			},
			{
				id: "temperature",
				common: {
					name: temperature === undefined ? localized("Temperature level", "Temperaturstufe") : localized("Temperature", "Temperatur"),
					type: "number", unit: temperature === undefined ? undefined : "°C", read: true, write: false,
				},
				value: temperature ?? temperatureLevel,
			},
			{
				id: "rinse_cycles",
				common: { name: localized("Rinse cycles", "Spülzyklen"), type: "number", read: true, write: false },
				value: rinse,
			},
			{
				id: "spin_speed",
				common: { name: localized("Spin speed", "Schleuderdrehzahl"), type: "number", unit: spinByLevel[spinLevel] === undefined ? undefined : "rpm", read: true, write: false },
				value: spinByLevel[spinLevel] ?? spinLevel,
			},
			{
				id: "drying_degree",
				common: {
					name: localized("Drying degree", "Trocknungsgrad"), type: "number", read: true, write: false,
					states: { 0: valueText("Off", "Aus"), 1: valueText("Low", "Niedrig"), 2: valueText("Medium", "Mittel"), 3: valueText("High", "Hoch") },
				},
				value: dryingDegreeByMode[dryingMode] ?? dryingMode,
			},
			{
				id: "soak_duration",
				common: { name: localized("Soak duration", "Dauer des Einweichens"), type: "number", unit: soakByLevel[soakLevel] === undefined ? undefined : "min", read: true, write: false },
				value: soakByLevel[soakLevel] ?? soakLevel,
			},
			{
				id: "dry_care_mode",
				common: {
					name: localized("Dry care", "Pflege beim Trocknen"), type: "number", read: true, write: false,
					states: { 0: valueText("Off", "Aus"), 1: valueText("Soft", "Sanft"), 2: valueText("Normal", "Normal") },
				},
				value: dryCareMode,
			},
		];

		states.push({
			id: "total_time",
			common: { name: localized("Total program time", "Gesamtdauer des Programms"), type: "number", unit: "min", read: true, write: false },
			value: totalTime ?? null,
		});

		const displayFields: Record<string, { dp: string; values?: Record<string, string | number | null> }> = {
			program: { dp: "205" }, mode: { dp: "204" },
			temperature: { dp: "207", values: temperatureByLevel },
			rinse_cycles: { dp: "208" }, spin_speed: { dp: "209", values: spinByLevel },
			drying_degree: { dp: "210", values: dryingDegreeByMode },
			soak_duration: { dp: "233", values: soakByLevel }, dry_care_mode: { dp: "244" },
		};
		for (const state of states) {
			const field = displayFields[state.id];
			if (!field) continue;
			const metadata = this.getRawDeviceStatusCommon(duid, field.dp, "number", status);
			// An unknown temperature remains an explicitly named level, without a physical unit.
			if (typeof metadata.name === "object" && !(state.id === "temperature" && temperature === undefined)) state.common.name = metadata.name;
			const labels = field.values ? getZeoOneAliasStates(metadata, field.values) : metadata.states;
			if (labels) state.common.states = { ...state.common.states as Record<string, string>, ...labels as Record<string, string> };
		}

		await Promise.all(states.map(async ({ id, common, value }) => {
			const path = `${customProgramPath}.${id}`;
			await this.adapter.ensureState(path, common);
			await this.adapter.setStateChanged(path, { val: value, ack: true });
		}));
	}
}
