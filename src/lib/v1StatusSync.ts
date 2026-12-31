type Status = Record<string, unknown>;
type Send = (method: string, params: unknown, signal: AbortSignal) => Promise<unknown>;

export function isClassicV1(version: unknown): boolean {
	return version === "1.0" || version === "L01";
}

function record(value: unknown): value is Status {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function unwrap(value: unknown): unknown {
	if (record(value) && "version" in value) value = value.data;
	return Array.isArray(value) ? value[0] : value;
}

/** One per device. The existing poll ticker drives discovery, renewal and bounded retries. */
export class V1StatusSync {
	private supported?: boolean;
	private pending?: AbortController;
	private due = 0;
	private failures = 0;
	private subscribed = false;
	private msgId = 0;
	private msgSeq = 0;
	private baseline = false;
	private cleaning: Status = {};
	private motion?: number;
	private lastPoll = 0;

	constructor(private readonly send: Send) {}

	public reset(newEpoch = false): void {
		this.pending?.abort();
		this.pending = undefined;
		this.due = this.failures = this.msgId = 0;
		// A disconnect invalidates the baseline, but older polls may still be in flight.
		if (newEpoch) this.msgSeq = 0;
		this.subscribed = this.baseline = false;
		this.motion = undefined;
		this.cleaning = {};
	}

	public async tick(now: number): Promise<void> {
		if (this.supported === false || this.pending || now < this.due) return;
		const request = new AbortController();
		this.pending = request;
		const { signal } = request;
		try {
			if (this.supported === undefined) {
				const init = unwrap(await this.send("app_get_init_status", [], signal));
				if (signal.aborted) return;
				const bits = record(init) ? init.new_feature_info_str : undefined;
				// IOTBaseMsg is bit 141, counting from the least significant hex digit.
				const bit = 141;
				this.supported = typeof bits === "string" && /^[a-f0-9]+$/i.test(bits) &&
					!!(parseInt(bits.at(-1 - Math.floor(bit / 4)) ?? "0", 16) & (1 << (bit % 4)));
				if (!this.supported) return;
			}
			const params = this.subscribed ? { time: 180 } : { time: 180, full_report: 1 };
			const ack = unwrap(await this.send("app_keep_alive", params, signal));
			if (signal.aborted) return;
			if (ack !== "ok" && ack !== true && ack !== 0) throw new Error("Keep-alive not acknowledged");
			this.subscribed = true;
			this.failures = 0;
			this.due = now + 175_000;
		} catch {
			if (signal.aborted) return;
			this.subscribed = false;
			this.due = now + (++this.failures <= 3 ? 5_000 : 175_000);
		} finally {
			if (this.pending === request) this.pending = undefined;
		}
	}

	public pollDue(now: number, activeTick: boolean): boolean {
		if (activeTick) return true;
		if (!this.subscribed || this.motion !== 0 || !this.baseline || now - this.lastPoll < 20_000) return false;
		this.lastPoll = now;
		return true;
	}

	public isStalePoll(status: Status): boolean {
		return !!this.supported && typeof status.msg_seq === "number" && status.msg_seq < this.msgSeq;
	}

	public observePoll(status: Status): void {
		this.lastPoll = Date.now();
		if (typeof status.msg_seq !== "number") return;
		this.msgSeq = status.msg_seq;
		this.baseline = true;
		this.motion = typeof status.is_motion_state === "number" ? status.is_motion_state : undefined;
		this.cleaning = record(status.cleaning_info) ? status.cleaning_info : {};
	}

	/** The existing ioBroker states hold unchanged values. Only cleaning_info needs a nested merge. */
	public receive(raw: unknown): Status | undefined {
		if (!this.supported || (!this.subscribed && !this.pending)) return;
		if (typeof raw === "string") {
			try {
				raw = JSON.parse(raw);
			} catch {
				return;
			}
		}
		if (!record(raw) || !record(raw.get_status)) return;
		const { msg_id, msg_seq, full_report, ...data } = raw.get_status;
		if (typeof msg_id !== "number" || !Number.isSafeInteger(msg_id) || msg_id <= this.msgId) return;
		if (typeof msg_seq !== "number" || !Number.isSafeInteger(msg_seq) || msg_seq <= this.msgSeq) return;
		const full = full_report === 1 || full_report === true;
		if (full ? !Number.isInteger(data.state) : !this.baseline) return;
		if ("state" in data && !Number.isInteger(data.state)) return;
		if ("cleaning_info" in data && !record(data.cleaning_info)) return;
		this.msgId = msg_id;
		this.msgSeq = msg_seq;
		this.baseline = true;
		if (full) {
			this.cleaning = {};
			this.motion = undefined;
		}
		if (typeof data.is_motion_state === "number") this.motion = data.is_motion_state;
		if (record(data.cleaning_info)) data.cleaning_info = this.cleaning = { ...this.cleaning, ...data.cleaning_info };
		const fields = Object.entries(data).filter(([key, value]) => /^[a-z][a-z0-9_]*$/i.test(key) &&
			!Object.hasOwn(Object.prototype, key) && key !== "map_diff" && value != null);
		return { ...Object.fromEntries(fields), msg_seq };
	}
}
