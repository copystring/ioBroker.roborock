import axios, { type AxiosInstance } from "axios";
import { createDecipheriv } from "node:crypto";
import { gunzipSync } from "node:zlib";

export interface CloudMapBackup {
	mapId: number;
	name: string;
	backupTime: number;
}

interface FileInfo { n: string; b?: string | number; u?: string }
const limit = 1024 * 1024;

function timestamp(row?: FileInfo): number {
	const seconds = Number(row?.b);
	return Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 8640000000000 ? seconds * 1000 : 0;
}

// Only the small, authenticated slot-to-map mapping is downloaded, never the map itself.
export async function loadCloudMapBackups(api: AxiosInstance, duid: string, signal?: AbortSignal): Promise<CloudMapBackup[]> {
	const options = { signal, timeout: 10000, maxContentLength: limit, maxRedirects: 0 };
	async function info(names: string[]): Promise<FileInfo[]> {
		const body = new URLSearchParams({ f: names.join(",") }).toString();
		const { data } = await api.post(`user/devicefile/${encodeURIComponent(duid)}/info`, body, {
			...options, headers: { "Content-Type": "application/x-www-form-urlencoded" },
		});
		if (data.success !== true) throw new Error();
		const result = typeof data.result === "string"
			? JSON.parse(gunzipSync(Buffer.from(data.result, "base64"), { maxOutputLength: limit }).toString("utf8")) : data.result;
		const files = Array.isArray(result) ? result : result?.f;
		if (!Array.isArray(files) || files.length > names.length || new Set(files.map(row => String(row.n))).size !== files.length ||
			files.some(row => !names.includes(String(row.n)))) throw new Error();
		return files;
	}

	try {
		const slots = await info(["0", "1", "2", "3", "4"]);
		if (!slots.length) return [];
		const { data } = await api.get("user/devicefile/key", options);
		if (data.success !== true || typeof data.result?.k !== "string") throw new Error();
		const key = Buffer.from(data.result.k, "utf8");
		const mappings = await Promise.all(slots.map(async slot => {
			const url = new URL(slot.u ?? "");
			if (url.protocol !== "https:" || url.username || url.password || url.port ||
				!/(^|\.)(roborock\.(com|cn)|amazonaws\.com(\.cn)?|aliyuncs\.com)$/.test(url.hostname)) throw new Error();
			// Do not forward the account's Hawk credentials to object storage.
			const response = await axios.get(url.href, { ...options, responseType: "arraybuffer" });
			const bytes = Buffer.from(response.data);
			if (bytes.length <= 28) throw new Error();
			const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
			decipher.setAuthTag(bytes.subarray(-16));
			const mapping = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString("utf8"));
			const flag = Number(mapping.mapFlag);
			if (!/^\d+$/.test(String(mapping.mapFlag)) || !Number.isSafeInteger(flag) || flag > 64 ||
				typeof mapping.name !== "string" || !mapping.name || mapping.name.includes(",")) throw new Error();
			const mapId = Math.max(flag, 2) - 2;
			const name = typeof mapping.map_user_name === "string" && mapping.map_user_name ? mapping.map_user_name : `Map ${mapId}`;
			return { mapId, name, target: mapping.name as string, time: timestamp(slot) };
		}));
		const missing = [...new Set(mappings.filter(item => !item.time).map(item => item.target))];
		const targets = missing.length ? await info(missing) : [];
		const latest = new Map<number, CloudMapBackup>();
		for (const { mapId, name, target, time } of mappings) {
			const backupTime = time || timestamp(targets.find(row => row.n === target));
			if (!backupTime || latest.get(mapId)?.backupTime === backupTime) throw new Error();
			if ((latest.get(mapId)?.backupTime ?? 0) < backupTime) latest.set(mapId, { mapId, name, backupTime });
		}
		return [...latest.values()];
	} catch {
		// Axios errors may include signed URLs, keys and authorization headers.
		throw new Error("Cloud map metadata unavailable");
	}
}
