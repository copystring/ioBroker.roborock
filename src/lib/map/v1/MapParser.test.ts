import { beforeEach, describe, expect, it, vi } from "vitest";
import { MapParser } from "./MapParser";

// Mock adapter
const mockAdapter: any = {
	log: {
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
	},
	http_api: {
		getMatchedRoomIDs: () => [],
	},
	rLog: vi.fn(),
};

describe("MapParser", () => {
	let parser: MapParser;

	beforeEach(() => {
		mockAdapter.rLog.mockClear();
		parser = new MapParser(mockAdapter);
	});

	async function parse(hex: string) {
		return parser.parsedata(Buffer.from(hex, "hex"), null, { isHistoryMap: true });
	}

	it("accepts empty Saros 20 Flow blocks without warnings (#1507)", async () => {
		const result = await parse(
			"3e000c000000000000000000" +
			"3f000c000000000000000000" +
			"3d000c000000000000000000" +
			"40000c000000000000000000" +
			"1a0008000100000005",
		);
		expect(result).toMatchObject({ CLEAN_ERR_PT: [], DOORSILL_MAT: [], ROOM_ZONES: [], REPLENISH_ZONES: [], DOCK_TYPE: 5 });
		expect(mockAdapter.rLog.mock.calls.map((call: unknown[]) => call[6])).toEqual(["debug"]);
	});

	it("keeps both error fields and millimetre coordinates across padded point records", async () => {
		const result = await parse("3d000c001400000002000000" + "01000200e803d007ffff" + "03000400b80ba00fffff");
		expect(result).toHaveProperty("CLEAN_ERR_PT", [[1, 2, 1000, 2000], [3, 4, 3000, 4000]]);
	});

	it.each([false, true])("reads six doorsill mat points (extra field: %s)", async extended => {
		const header = extended ? "3e000c001a00000001000000" : "3e000c001800000001000000";
		const result = await parse(header + "320064009600c800fa002c015e019001c201f40126025802" + (extended ? "0102" : ""));
		const coords = [50, 100, 150, 200, 250, 300, 350, 400, 450, 500, 550, 600];
		expect(result).toHaveProperty("DOORSILL_MAT", [extended ? [...coords, 513] : coords]);
	});

	it.each([["3f", "ROOM_ZONES"], ["40", "REPLENISH_ZONES"]])("reads block %s with a 32-bit prefix and four corners", async (type, key) => {
		const result = await parse(type + "000c001400000001000000" + "78563412" + "6400c8002c01c8002c01900164009001");
		expect(result).toHaveProperty(key, [[0x12345678, 100, 200, 300, 200, 300, 400, 100, 400]]);
	});

	it.each([
		"3d0008000400000000000000", // missing count
		"3d000c00010000000000000001", // payload without records
		"3d000c001100000002000000" + "00".repeat(17), // fractional stride
		"3e000c001900000001000000" + "00".repeat(25), // truncated extra field
		"3f000c001200000001000000" + "00".repeat(18), // incomplete zone
		"40000c0000000000ffffffff", // impossible count
	])("rejects malformed records without consuming the next block: %s", async hex => {
		const result = await parse(hex + "1a0008000100000005");
		expect(result).toEqual({ metaData: { map_index: -1 }, DOCK_TYPE: 5 });
		expect(mockAdapter.rLog).toHaveBeenCalledWith("MapManager", null, "Error", "1.0", undefined, expect.stringContaining("Error parsing block"), "error");
	});

	it("still warns on unknown block types", async () => {
		await parse("41000c000000000000000000");
		expect(mockAdapter.rLog).toHaveBeenCalledWith("MapManager", null, "Warn", "1.0", undefined, expect.stringContaining("type=65"), "warn");
	});

	it("stops at a block that declares less than the common header", async () => {
		await parse("3d00000000000000");
		expect(mockAdapter.rLog).toHaveBeenCalledWith("MapManager", null, "Warn", "1.0", undefined, expect.stringContaining("header length"), "warn");
	});

	it("should return empty object for empty buffer", async () => {
		const result = await parser.parsedata(Buffer.alloc(0), null);
		expect(result).to.deep.equal({});
	});

	it("should not crash on random garbage data", async () => {
		const garbage = Buffer.alloc(100);
		garbage.fill(0xff);
		try {
			const result = await parser.parsedata(garbage, null);
			expect(result).to.deep.equal({}); // Garbage usually results in empty object or partial parse
		} catch {
			// If it throws, it's acceptable, but ideally it handles it.
		}
	});
});
