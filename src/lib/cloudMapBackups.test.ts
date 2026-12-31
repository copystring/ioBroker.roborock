import axios, { type AxiosInstance } from "axios";
import { createCipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { http_api } from "./httpApi";
import { gzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { loadCloudMapBackups } from "./cloudMapBackups";

afterEach(() => vi.restoreAllMocks());

it("signs the decoded backup form with the real Hawk interceptor, not the encoded wire bytes", async () => {
	const client = new http_api({ rLog: vi.fn() } as never);
	client.loginApi = axios.create();
	const rriot = { u: "user", s: "session", h: "synthetic", r: { a: "https://example.invalid/" } };
	client.userData = { token: "fixture", rriot } as typeof client.userData;
	await client.initializeRealApi();
	const api = client.realApi!;
	const seen: string[] = [];
	api.defaults.adapter = async config => {
		const header = String(config.headers.Authorization);
		const [, ts, nonce, mac] = /ts="(\d+)", nonce="([^"]+)", mac="([^"]+)"/.exec(header)!;
		const path = `/${config.url}`;
		const hash = createHash("md5").update(path).digest("hex");
		const body = config.method === "post" ? "990e144dc7c0b0a7d15849b3e78f5cd9" : "";
		if (body) expect(config.data).toBe("f=0%2C1%2C2%2C3%2C4");
		const expected = createHmac("sha256", rriot.h).update(`user:session:${nonce}:${ts}:${hash}::${body}`).digest("base64");
		seen.push(path);
		expect(mac).toBe(expected);
		return { status: 200, statusText: "OK", headers: {}, config, data: { success: true, result: [] } };
	};
	await api.get("user/devicefile/key");
	await loadCloudMapBackups(api, "test");
	expect(seen).toEqual(["/user/devicefile/key", "/user/devicefile/test/info"]);
});

function fixture() {
	const k = randomBytes(16).toString("hex");
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", Buffer.from(k), iv);
	const data = Buffer.concat([iv, cipher.update(JSON.stringify({ mapFlag: 5, name: "file", map_user_name: "Floor" })), cipher.final(), cipher.getAuthTag()]);
	const download = vi.spyOn(axios, "get").mockResolvedValue({ data });
	const row = { n: "0", b: "-", u: "https://files.roborock.com/a" };
	const post = vi.fn().mockImplementationOnce(async () => ({ data: { success: true, result: gzipSync(JSON.stringify({ f: [row] })).toString("base64") } }))
		.mockResolvedValue({ data: { success: true, result: [{ n: "file", b: "123" }] } });
	const api = { post, get: vi.fn().mockResolvedValue({ data: { success: true, result: { k } } }) } as unknown as AxiosInstance;
	return { api, download, row, data, post };
}

it("resolves the authenticated mapFlag, not the file slot, and falls back to target time", async () => {
	const { api, download, post, row } = fixture();
	await expect(loadCloudMapBackups(api, "test")).resolves.toEqual([{ mapId: 3, name: "Floor", backupTime: 123000 }]);
	expect(post).toHaveBeenNthCalledWith(1, "user/devicefile/test/info", "f=0%2C1%2C2%2C3%2C4", expect.anything());
	expect(post).toHaveBeenNthCalledWith(2, "user/devicefile/test/info", "f=file", expect.anything());
	expect(download).toHaveBeenCalledExactlyOnceWith(row.u, expect.objectContaining({ maxRedirects: 0 }));
});

it("rejects tampering and never follows untrusted links", async () => {
	const { api, download, data } = fixture();
	data[12] ^= 1;
	await expect(loadCloudMapBackups(api, "test")).rejects.toThrow("Cloud map metadata unavailable");
	const next = fixture();
	next.row.u = "https://roborock.com.invalid/a";
	await expect(loadCloudMapBackups(next.api, "test")).rejects.toThrow("Cloud map metadata unavailable");
	expect(download).toHaveBeenCalledTimes(1);
});
