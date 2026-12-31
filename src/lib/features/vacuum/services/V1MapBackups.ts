import type { FeatureDependencies } from "../../baseDeviceFeatures";
import { normalizeStatusResponse } from "../../statusResponse";
import { unwrapMapResponse } from "./V1MapService";

export function backupMode(info: unknown): "manual" | "history" | "cloud" | undefined {
	if (!info || typeof info !== "object" || !("feature_info" in info)) return;
	const features = info.feature_info;
	if (!Array.isArray(features) || !features.length || !features.every(id =>
		(typeof id === "number" || (typeof id === "string" && /^\d+$/.test(id))) && Number.isSafeInteger(Number(id)) && Number(id) >= 0)) return;

	// The app routes cloud-capable devices away from the legacy backup dialog.
	// Bit 151 is in the hex string, not in the numeric new_feature_info mask.
	const hex = "new_feature_info_str" in info ? info.new_feature_info_str : undefined;
	if (hex != null && hex !== "" && (typeof hex !== "string" || !/^[0-9a-f]+$/i.test(hex) || hex.length > 1024)) return;
	if (typeof hex === "string" && hex) {
		const bits = BigInt(`0x${hex}`);
		// Without firmware privacy reporting, consent depends on private app storage.
		if (bits & (1n << 151n)) return bits & (1n << 167n) ? "cloud" : undefined;
	}
	if (!features.some(id => Number(id) === 120)) return "history";
	const bits = "new_feature_info" in info ? info.new_feature_info : undefined;
	if (typeof bits === "number" && Number.isSafeInteger(bits) && bits >= 0 && Math.floor(bits / 2 ** 49) % 2 === 1) return "manual";
}

interface HistoryEntry {
	id: number;
	time: number;
}

export class V1MapHistory {
	private readonly folder: string;
	private entries: HistoryEntry[] = [];
	private selected?: HistoryEntry;
	private busy = false;
	private storageEnabled = true;

	constructor(private deps: FeatureDependencies, private duid: string) {
		this.folder = `Devices.${duid}.mapBackups.history`;
	}

	private async fetchEntries(): Promise<HistoryEntry[]> {
		const data = unwrapMapResponse(await this.deps.adapter.requestsHandler.sendRequest(this.duid, "get_recover_maps", []));
		if (!Array.isArray(data)) throw new Error("Invalid map history");
		const ids = new Set<number>();
		const entries = data.map(pair => {
			if (!Array.isArray(pair) || pair.length !== 2) throw new Error("Invalid history pair");
			const [id, seconds] = pair;
			if (!Number.isSafeInteger(id) || id < 0 || ids.has(id) || !Number.isSafeInteger(seconds) || seconds <= 0 || seconds > 8640000000000) {
				throw new Error("Invalid or ambiguous map history");
			}
			ids.add(id);
			return { id, time: seconds * 1000 };
		});
		// SingleMapDataProvider shows manual edits (ID 3) first and at most two rows.
		return entries.sort((a, b) => Number(b.id === 3) - Number(a.id === 3) || b.time - a.time).slice(0, 2);
	}

	public async select(id: unknown): Promise<void> {
		if (this.busy) throw new Error("Map history busy");
		const entry = this.storageEnabled ? this.entries.find(candidate => candidate.id === id) : undefined;
		this.selected = undefined;
		this.busy = true;
		try {
			await this.deps.adapter.setState(`${this.folder}.selectedId`, entry?.id ?? -1, true);
			if (this.storageEnabled) this.selected = entry;
		} finally {
			await this.finish();
		}
		if (!entry && id !== -1) throw new Error("Invalid history selection");
	}

	public async setStorage(enabled: boolean): Promise<void> {
		if (enabled === this.storageEnabled) return;
		this.storageEnabled = enabled;
		this.selected = undefined;
		this.storageChanged = true;
		if (!this.busy) await this.finish();
	}

	private storageChanged = false;

	private async finish(): Promise<void> {
		// Storage can change during any awaited state write. Reconcile before unlocking.
		this.busy = true;
		try {
			while (this.storageChanged) {
				this.storageChanged = false;
				this.selected = undefined;
				await this.publish(this.storageEnabled ? await this.fetchEntries() : []);
			}
		} finally {
			this.busy = false;
		}
	}

	public async refresh(): Promise<void> {
		if (this.busy) throw new Error("Map history busy");
		if (!this.storageEnabled) throw new Error("Map saving disabled");
		this.busy = true;
		this.selected = undefined;
		try {
			const entries = await this.fetchEntries().catch(async error => {
				await this.publish([]);
				throw error;
			});
			await this.publish(entries);
		} finally {
			await this.finish();
		}
	}

	public async restore(refreshMap: () => Promise<void>): Promise<void> {
		if (this.busy) throw new Error("Map history busy");
		const entry = this.selected;
		if (!entry) throw new Error("Select a history entry first");
		this.busy = true;
		this.selected = undefined;
		try {
			await this.deps.adapter.setState(`${this.folder}.selectedId`, -1, true);
			// A robot may reuse the same slot for a different version.
			const current = await this.fetchEntries();
			if (!current.some(item => item.id === entry.id && item.time === entry.time)) {
				await this.publish(current);
				throw new Error("Map history changed; select again");
			}
			const requests = this.deps.adapter.requestsHandler;
			const status = normalizeStatusResponse(await requests.sendRequest(this.duid, "get_prop", ["get_status"]), "state");
			if (!this.storageEnabled || (status.lab_status !== 1 && status.lab_status !== 3) || status.in_fresh_state !== 1 || (status.in_cleaning ?? 0) !== 0 ||
				(status.state !== 3 && status.state !== 8 && status.state !== 100)) throw new Error("Robot not ready for map restore");
			const result = unwrapMapResponse(await requests.sendRequest(this.duid, "recover_map", [entry.id], { retries: 0, priority: 1 }));
			if (!Array.isArray(result) || result[0] !== "ok") throw new Error("recover_map: unconfirmed response; check map before retrying");
			await refreshMap();
			await this.publish(await this.fetchEntries());
		} finally {
			await this.finish();
		}
	}

	private async publish(items: HistoryEntry[]): Promise<void> {
		const entries = this.storageEnabled ? items : [];
		const { adapter, setFolderNotExistsAsync, setFolderNameAsync, ensureState } = this.deps;
		const labels = adapter.translations;
		const states: Record<string, string> = { "-1": labels.map_history_select || "Select a map" };
		await setFolderNotExistsAsync(`${this.folder}.maps`);
		// Clear stale slots, including those left by a previous adapter instance.
		const oldIds = new Set(this.entries.map(item => item.id));
		if (!oldIds.size) {
			const existing = await adapter.getStatesAsync(`${this.folder}.maps.*.time`);
			for (const path of Object.keys(existing ?? {})) {
				const id = path.split(".").at(-2);
				if (id && /^\d+$/.test(id)) oldIds.add(Number(id));
			}
		}
		for (const id of oldIds) {
			if (entries.some(item => item.id === id)) continue;
			await adapter.setStateChanged(`${this.folder}.maps.${id}.time`, { val: 0, ack: true });
			await adapter.setStateChanged(`${this.folder}.maps.${id}.name`, { val: "", ack: true });
		}
		for (const { id, time } of entries) {
			const name = id === 3 ? labels.manual_edit_map || "Manual edit" : labels.auto_update_map || "Automatic update";
			states[id] = `${name} | ${new Date(time).toISOString()}`;
			const path = `${this.folder}.maps.${id}`;
			await setFolderNameAsync(path, name);
			await ensureState(`${path}.name`, { type: "string", role: "text", write: false });
			await ensureState(`${path}.time`, { type: "number", role: "value.time", write: false });
			await adapter.setStateChanged(`${path}.name`, { val: name, ack: true });
			await adapter.setStateChanged(`${path}.time`, { val: time, ack: true });
		}
		const selector = `${this.folder}.selectedId`;
		await ensureState(selector, { name: states["-1"], type: "number", role: "level", states, def: -1, write: true });
		await adapter.setState(selector, -1, true);
		this.entries = entries;
	}
}
