import type { Frame } from "./messageParser";

/** Position of a frame in the output of a device: its frame counter (uint32). */
export type FramePosition = Pick<Frame, "seq">;

/** Lets the sender of a request see when it goes out and which frame answers it. A retry calls both again. */
export interface RequestObserver {
	onSend(): void;
	onResponse(frame: FramePosition): void;
}

/**
 * newer: sent after the last accepted frame.
 * duplicate: the last accepted frame again.
 * older: a late frame, or the first one after the counter restarted. Only the answer to a request can tell.
 * unclear: the order of the frames of this device is not known.
 */
export type FrameVerdict = "newer" | "duplicate" | "older" | "unclear";

/** The last accepted frame at the moment a request was sent. */
export interface FrameMark {
	readonly seq: number;
	readonly epoch: number;
}

/** Whether a frame was sent after another one of the same epoch. Wraps like the counter itself. */
export function isAfter(seq: number, reference: number): boolean {
	const distance = (seq - reference) >>> 0;
	return distance !== 0 && distance < 0x80000000;
}

/**
 * Remembers the newest accepted frame for one kind of data of one device, by the frame counter alone.
 *
 * The device creates the answer to a request after every frame that was received before the request was sent.
 * So an answer that is not after the mark of its request proves that the counter restarted: a new epoch begins.
 * Neither the clock nor a reconnect is needed for that, and nothing else resets the counter.
 */
export class FrameOrder {
	private last?: number;
	private epoch = 0;
	private checks: FramePosition[] = [];

	/** Marks the moment at which a request is sent. */
	public mark(): FrameMark | undefined {
		return this.last === undefined ? undefined : { seq: this.last, epoch: this.epoch };
	}

	/** Accepts the frame if it is newer. `mark` belongs to the request that the frame answers. */
	public accept(frame: FramePosition, mark?: FrameMark): FrameVerdict {
		if (this.last === undefined) {
			this.last = frame.seq;
			return "newer";
		}
		// A request sent before the reset cannot establish freshness in this epoch.
		if (mark && mark.epoch !== this.epoch) return "older";
		if (mark && !isAfter(frame.seq, mark.seq)) {
			this.epoch++;
			this.last = frame.seq;
			return "newer";
		}
		if (frame.seq === this.last) return "duplicate";
		if (!isAfter(frame.seq, this.last)) return "older";
		this.last = frame.seq;
		return "newer";
	}

	/** Keeps an older frame until an answer tells whether it was late or the counter restarted. */
	public addCheck(frame: FramePosition): void {
		this.checks.push(frame);
	}

	/** The older frames that no answer has explained yet. One answer is enough for all of them. */
	public openChecks(): readonly FramePosition[] {
		return [...this.checks];
	}

	public closeChecks(done: readonly FramePosition[]): void {
		this.checks = this.checks.filter(check => !done.includes(check));
	}
}
