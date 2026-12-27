import type { CloudMapBackup } from "../../../cloudMapBackups";
import type { FeatureDependencies } from "../../baseDeviceFeatures";
import { unwrapMapResponse, type V1MapService } from "./V1MapService";

export const cloudMethods = ["app_backup_file_to_server", "app_recover_server_backup_file"] as const;

// The robot reports one operation at a time: four groups of processing/success/failure.
function migrationCode(value: unknown): number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 12 ? value : -1;
}

export class V1CloudMapBackups {
	private readonly folder: string;
	private entries: CloudMapBackup[] = [];
	private busy = false;
	private last = -1;
	private retryAt?: number;
	private pending?: { start: number; previous: number };
	private readonly transitions: number[] = [];

	constructor(private deps: FeatureDependencies, private duid: string, private maps: V1MapService) {
		this.folder = `Devices.${duid}.mapBackups.cloud`;
	}

	private async authorize(): Promise<void> {
		if (!this.deps.http_api.isDeviceOwner(this.duid)) throw new Error("Device ownership required");
		const result = unwrapMapResponse(await this.deps.adapter.requestsHandler.sendRequest(this.duid,
			"app_get_robot_setting", { name: "enable_file_back_up" }, { retries: 0 }));
		// Bit 0 enabled, bits 1–2 privacy agreement (1 = agreed). Never change either setting.
		if (!result || typeof result !== "object" || !("status" in result) || result.status !== 3) {
			throw new Error("Enable cloud backup and confirm privacy settings in the Roborock app");
		}
	}

	private async publish(entries: CloudMapBackup[]): Promise<void> {
		const { setFolderNotExistsAsync, ensureState, adapter } = this.deps;
		this.entries = [];
		const base = `${this.folder}.maps`;
		await setFolderNotExistsAsync(base);
		const old = await adapter.getStatesAsync(`${base}.*.backupTime`);
		for (const path of Object.keys(old ?? {})) {
			const id = path.split(".").at(-2);
			if (!id || !/^\d+$/.test(id) || entries.some(entry => entry.mapId === Number(id))) continue;
			await adapter.setStateChanged(`${base}.${id}.backupTime`, { val: 0, ack: true });
			await adapter.setStateChanged(`${base}.${id}.name`, { val: "", ack: true });
		}
		for (const { mapId, name, backupTime } of entries) {
			const path = `${base}.${mapId}`;
			await setFolderNotExistsAsync(path);
			await ensureState(`${path}.name`, { type: "string", role: "text", write: false });
			await ensureState(`${path}.backupTime`, { type: "number", role: "value.time", write: false });
			await adapter.setStateChanged(`${path}.name`, { val: name, ack: true });
			await adapter.setStateChanged(`${path}.backupTime`, { val: backupTime, ack: true });
		}
		this.entries = entries;
	}

	public async observe(value: unknown): Promise<void> {
		const code = migrationCode(value);
		if (code < 0) return;
		if (this.busy) {
			if (code !== (this.transitions.at(-1) ?? this.last)) this.transitions.push(code);
			return;
		}
		this.busy = true;
		try {
			await this.applyStatus(code);
		} finally {
			await this.drain();
		}
	}

	private async drain(): Promise<void> {
		try {
			while (this.transitions.length) await this.applyStatus(this.transitions.shift()!);
		} finally {
			this.busy = false;
		}
	}

	private async applyStatus(code: number): Promise<void> {
		const retry = this.retryAt !== undefined && Date.now() >= this.retryAt;
		if (code === this.last && !retry) return;
		try {
			const first = this.last < 0;
			const changed = this.last !== code;
			this.last = code;
			for (const [field, offset] of [["back_up_migration", 0], ["recover_migration", 3]] as const) {
				const path = `${this.folder}.${field}`;
				if (first) {
					const labels = this.deps.adapter.translations;
					await this.deps.ensureState(path, {
						type: "number", role: "value", write: false,
						states: {
							0: labels.map_backup_idle || "Idle",
							1: labels.map_backup_processing || "Processing",
							2: labels.map_backup_succeeded || "Succeeded",
							3: labels.map_backup_failed || "Failed"
						}
					});
				}
				const val = code > offset && code <= offset + 3 ? code - offset : 0;
				await this.deps.adapter.setStateChanged(path, { val, ack: true });
			}
			if (this.pending && (code === this.pending.start || code === 0)) this.pending.previous = code;
			if (this.pending && code !== this.pending.previous && (code === this.pending.start + 1 || code === this.pending.start + 2)) {
				this.pending = undefined;
			}
			if (!first && !retry && ![2, 3, 5, 6, 8, 11].includes(code)) return;
			if (!first && changed && code === 5) {
				await this.maps.refreshAfterCloudRestore();
			}
			await this.authorize();
			await this.publish(await this.deps.http_api.getCloudMapBackups(this.duid));
			this.retryAt = undefined;
		} catch {
			this.retryAt = this.retryAt === undefined ? 0 : Date.now() + 60_000;
			await this.publish([]);
			this.deps.adapter.log.debug("Cloud map list unavailable; verify backup settings in the app");
		}
	}

	public async run(method: typeof cloudMethods[number]): Promise<void> {
		if (this.busy || this.pending) throw new Error("Cloud operation in progress or unconfirmed");
		this.busy = true;
		try {
			await this.authorize();
			const restore = method === cloudMethods[1];
			const fresh = await this.deps.http_api.getCloudMapBackups(this.duid);
			const maps = await this.maps.updateMultiMapsList();
			if (!maps) throw new Error("Cannot verify saved maps");
			const { flag, migration } = await this.maps.activeBackupMap(maps);
			const code = migrationCode(migration);
			if (code < 0 || code % 3 === 1) throw new Error("Cloud status unknown or busy");
			const current = fresh.find(entry => entry.mapId === flag);
			const shown = this.entries.find(entry => entry.mapId === flag);
			if (current?.backupTime !== shown?.backupTime || current?.name !== shown?.name || (restore && !current)) {
				await this.publish(fresh);
				throw new Error("Backup missing or changed; check the active map before retrying");
			}
			if (!this.deps.http_api.isDeviceOwner(this.duid)) throw new Error("Device ownership required");
			if (this.transitions.length) throw new Error("Cloud status changed; verify before retrying");
			this.last = code;
			this.pending = { start: restore ? 4 : 1, previous: code };
			const result = unwrapMapResponse(await this.deps.adapter.requestsHandler.sendRequest(this.duid, method,
				{ map_index: flag, full: 0 }, { priority: 1, retries: 0 }));
			if (!Array.isArray(result) || result[0] !== "ok") throw new Error("Cloud operation unconfirmed; verify in app");
		} finally {
			await this.drain();
		}
	}
}
