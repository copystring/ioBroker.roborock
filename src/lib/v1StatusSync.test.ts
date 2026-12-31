import { describe, expect, it, vi } from "vitest";
import { V1StatusSync, isClassicV1 } from "./v1StatusSync";

const flags = (bit: number) => [{ new_feature_info_str: (1n << BigInt(bit)).toString(16) }];
const report = (msg_id: number, msg_seq: number, data = {}) => ({ get_status: { msg_id, msg_seq, ...data } });

function setup(bit = 141) {
	const send = vi.fn(async (method: string, _params: unknown, _signal: AbortSignal): Promise<unknown> =>
		method === "app_get_init_status" ? flags(bit) : ["ok"]);
	return { sync: new V1StatusSync(send), send };
}

it("uses classic V1 protocols only", () => {
	expect(["1.0", "L01", "A01", "B01", undefined].map(isClassicV1)).toEqual([true, true, false, false, false]);
});

it.each([140, 142])("does not subscribe for adjacent bit %i", async bit => {
	const { sync, send } = setup(bit);
	await sync.tick(0);
	await sync.tick(200000);
	expect(send).toHaveBeenCalledTimes(1);
	expect(sync.receive(report(1, 1, { full_report: 1, state: 8 }))).toBeUndefined();
});

it("starts once, renews without full_report, and requests a fresh baseline on reconnect", async () => {
	const { sync, send } = setup();
	await Promise.all([sync.tick(0), sync.tick(1)]);
	await sync.tick(174999);
	expect(send).toHaveBeenCalledTimes(2);
	expect(send.mock.calls[1].slice(0, 2)).toEqual(["app_keep_alive", { time: 180, full_report: 1 }]);
	await sync.tick(175000);
	expect(send.mock.calls[2][1]).toEqual({ time: 180 });
	sync.reset();
	await sync.tick(175001);
	expect(send.mock.calls[3][1]).toEqual({ time: 180, full_report: 1 });
});

it("limits failed subscriptions to three retries before backing off", async () => {
	const { sync, send } = setup();
	send.mockResolvedValueOnce(flags(141)).mockRejectedValue(new Error("offline"));
	for (const n of [0, 1000, 5000, 10000, 15000, 20000, 25000]) await sync.tick(n);
	expect(send).toHaveBeenCalledTimes(5);
});

it("cancels a pending discovery on shutdown", async () => {
	const { sync, send } = setup();
	const pending = sync.tick(0);
	sync.reset();
	await pending;
	expect(send.mock.calls[0][2].aborted).toBe(true);
	expect(send).toHaveBeenCalledTimes(1);
});

it("keeps active polling fast and limits idle retries after a missed poll", async () => {
	const { sync } = setup();
	await sync.tick(0);
	const now = Date.now();
	sync.observePoll({ msg_seq: 1, is_motion_state: 0 });
	expect(sync.pollDue(now + 2000, true)).toBe(true);
	expect(sync.pollDue(now + 19000, false)).toBe(false);
	expect(sync.pollDue(now + 21000, false)).toBe(true);
	expect(sync.pollDue(now + 22000, false)).toBe(false);
});

describe("142 reports", () => {
	it("requires a baseline, drops stale data and merges cleaning_info only", async () => {
		const { sync } = setup();
		await sync.tick(0);
		expect(sync.receive(report(1, 1, { battery: 44 }))).toBeUndefined();
		expect(sync.receive({ map_diff: {} })).toBeUndefined();
		expect(sync.receive("bad json")).toBeUndefined();
		const full = report(2, 3, { full_report: 1, state: 8, battery: 50, cleaning_info: { a: 1, b: 2 } });
		expect(sync.receive(JSON.stringify(full))).toEqual({ state: 8, battery: 50, cleaning_info: { a: 1, b: 2 }, msg_seq: 3 });
		expect(sync.receive(report(2, 4, { battery: 0 }))).toBeUndefined();
		expect(sync.receive(report(3, 2, { battery: 0 }))).toBeUndefined();
		expect(sync.receive(report(4, 5, { cleaning_info: { a: 0 }, map_diff: {}, "x.y": 1 }))).toEqual({ cleaning_info: { a: 0, b: 2 }, msg_seq: 5 });
		sync.reset();
		expect(sync.receive(report(5, 6, { state: 18 }))).toBeUndefined();
	});
});
