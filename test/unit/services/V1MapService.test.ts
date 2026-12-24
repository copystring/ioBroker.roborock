import { beforeEach, describe, expect, it, vi } from "vitest";

import { V1MapService } from "../../../src/lib/features/vacuum/services/V1MapService";

const ID = "Devices.duid-1.map.robotPosition";

describe("V1MapService robotPosition", () => {
	const setStateChangedAsync = vi.fn().mockResolvedValue(undefined);
	const ensureState = vi.fn().mockResolvedValue(undefined);
	let service: any;

	beforeEach(() => {
		vi.clearAllMocks();
		service = new V1MapService({ adapter: { rLog: vi.fn(), setStateChangedAsync }, ensureState, ensureFolder: vi.fn() } as any, "duid-1");
		service.mapManager = { saveGeneratedMap: vi.fn().mockResolvedValue(undefined) };
		service.lastMapStatus = 1 << 2;
	});

	it("writes position, angle and the index of the current map", async () => {
		await service.processMapResults({ mapBase64: "", mapData: { ROBOT_POSITION: { position: [25100, 25495], angle: -2 } } });

		expect(ensureState).toHaveBeenCalledWith(ID, expect.objectContaining({ type: "string", role: "json", write: false }));
		expect(setStateChangedAsync).toHaveBeenCalledWith(ID, { val: '{"x":25100,"y":25495,"angle":-2,"mapIndex":1}', ack: true });
	});

	it("writes nothing without a position or while the current map is unknown", async () => {
		await service.processMapResults({ mapBase64: "", mapData: {} });
		service.lastMapStatus = -1;
		service.currentMapIndex = -1;
		await service.processMapResults({ mapBase64: "", mapData: { ROBOT_POSITION: { position: [1, 2] } } });

		expect(setStateChangedAsync).not.toHaveBeenCalled();
	});
});
