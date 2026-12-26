import { describe, expect, it } from "vitest";
import { FrameOrder, isAfter } from "./frameOrder";

describe("isAfter", () => {
	it.each([
		["next frame", 11, 10, true],
		["same frame", 10, 10, false],
		["older frame", 9, 10, false],
		["uint32 wrap", 0, 0xffffffff, true],
		["late frame from before the wrap", 0xffffffff, 0, false],
	])("%s", (_name, seq, reference, expected) => {
		expect(isAfter(seq, reference)).toBe(expected);
	});
});

describe("FrameOrder", () => {
	const orderAt = (seq: number) => {
		const order = new FrameOrder();
		expect(order.accept({ seq })).toBe("newer");
		return order;
	};

	it("does not move on a rejected frame", () => {
		const order = orderAt(10);
		expect(order.accept({ seq: 9 })).toBe("older");
		expect(order.accept({ seq: 10 })).toBe("duplicate");
		expect(order.accept({ seq: 11 })).toBe("newer");
	});

	it("detects a restarted counter only by the answer to a request", () => {
		const order = orderAt(17000);
		expect(order.accept({ seq: 1 })).toBe("older");
		expect(order.accept({ seq: 2 }, order.mark())).toBe("newer");
		expect(order.accept({ seq: 3 })).toBe("newer");
	});

	it("compares a late answer with the last frame if it is after its mark", () => {
		const order = orderAt(10);
		const mark = order.mark();
		order.accept({ seq: 12 });
		expect(order.accept({ seq: 11 }, mark)).toBe("older");
	});

	it("begins only one epoch for concurrent requests", () => {
		const order = orderAt(17000);
		const mark = order.mark();
		expect(order.accept({ seq: 6 }, mark)).toBe("newer");
		expect(order.accept({ seq: 5 }, mark)).toBe("older");
		expect(order.accept({ seq: 17001 }, mark)).toBe("older");
		expect(order.accept({ seq: 7 }, mark)).toBe("older");
		expect(order.accept({ seq: 8 }, order.mark())).toBe("newer");
	});

	it("does not take the wrap for a restart", () => {
		const order = orderAt(0xffffffff);
		const mark = order.mark();
		order.accept({ seq: 1 });
		expect(order.accept({ seq: 0 }, mark)).toBe("older");
	});
});
