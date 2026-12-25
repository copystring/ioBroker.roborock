import type { Frame } from "./messageParser";

/** Position of a frame in the output of a device: the device clock in seconds and the frame counter (uint32). */
export type FramePosition = Pick<Frame, "seq" | "timestamp">;

/** Lets the sender of a request see when it goes out and which frame answers it. A retry calls both again. */
export interface RequestObserver {
	onSend(): void;
	onResponse(frame: FramePosition): void;
}

/**
 * newer: sent after the last accepted frame.
 * stale: a duplicate, or sent before the last accepted frame.
 * unclear: counter and clock contradict each other, e.g. a late frame from before a restart, or the clock was set back.
 */
export type FrameVerdict = "newer" | "stale" | "unclear";

/**
 * Compares the clock first, then the counter. While the counter runs, both agree. After a restart
 * the counter may begin again, then the clock still tells that the frame is newer.
 */
export function compareFrames(frame: FramePosition, last: FramePosition): FrameVerdict {
	const distance = (frame.seq - last.seq) >>> 0; // wraps like the counter itself
	const isAhead = distance !== 0 && distance < 0x80000000;

	if (frame.timestamp > last.timestamp) return "newer";
	if (frame.timestamp === last.timestamp) return isAhead ? "newer" : "stale";
	return isAhead ? "unclear" : "stale";
}

/** Remembers the newest accepted frame for one kind of data of one device. */
export class FrameOrder {
	private last?: FramePosition;

	/** Marks the moment at which a request is sent. */
	public mark(): FramePosition | undefined {
		return this.last;
	}

	/**
	 * Accepts the frame if it is newer. The answer to a request is newer in any case if nothing was
	 * accepted since the request was sent. This also recovers from a counter or clock that jumped back.
	 */
	public accept(frame: FramePosition, request?: { mark: FramePosition | undefined }): FrameVerdict {
		const isAnswerToLatest = request !== undefined && request.mark === this.last;
		const verdict = !this.last || isAnswerToLatest ? "newer" : compareFrames(frame, this.last);
		if (verdict === "newer") this.last = { seq: frame.seq, timestamp: frame.timestamp };
		return verdict;
	}
}
