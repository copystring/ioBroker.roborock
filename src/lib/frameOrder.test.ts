import { describe, expect, it } from "vitest";
import { compareFrames, FrameOrder } from "./frameOrder";

const at = (timestamp: number, seq: number) => ({ timestamp, seq });

describe("compareFrames", () => {
	it.each([
		["next frame", at(100, 11), at(100, 10), "newer"],
		["next frame, later second", at(101, 11), at(100, 10), "newer"],
		["duplicate", at(100, 10), at(100, 10), "stale"],
		["older frame of the same second", at(100, 9), at(100, 10), "stale"],
		["older frame", at(99, 9), at(100, 10), "stale"],
		["uint32 wrap within a second", at(100, 0), at(100, 0xffffffff), "newer"],
		["late frame from before the wrap", at(100, 0xffffffff), at(100, 0), "stale"],
		["counter restarted", at(160, 1), at(100, 17000), "newer"],
		["late frame from before the restart", at(100, 17001), at(160, 1), "unclear"],
	])("%s", (_name, frame, last, verdict) => {
		expect(compareFrames(frame, last)).toBe(verdict);
	});
});

describe("FrameOrder", () => {
	it("accepts the first frame", () => {
		expect(new FrameOrder().accept(at(1, 1))).toBe("newer");
	});

	it("does not move on a rejected frame", () => {
		const order = new FrameOrder();
		order.accept(at(100, 10));
		order.accept(at(99, 9));
		expect(order.accept(at(100, 10))).toBe("stale");
	});

	it("recovers with the answer to a new request if counter and clock both jumped back", () => {
		const order = new FrameOrder();
		order.accept(at(100, 17000));
		expect(order.accept(at(50, 1))).toBe("stale");
		expect(order.accept(at(50, 2), { mark: order.mark() })).toBe("newer");
		expect(order.accept(at(51, 3))).toBe("newer");
	});

	it("does not trust an answer if another frame was accepted since the request", () => {
		const order = new FrameOrder();
		order.accept(at(100, 10));
		const mark = order.mark();
		order.accept(at(100, 12));
		expect(order.accept(at(100, 11), { mark })).toBe("stale");
	});
});
