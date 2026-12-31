import type { Roborock } from "../main";

type FolderName = ioBroker.StringOrTranslated;
type FolderDb = Pick<Roborock, "getObjectAsync" | "setObjectNotExistsAsync" | "extendObject">;

/** One queue per relative folder ID. A default name never overrides an explicit one. */
export class FolderStore {
	private readonly entries = new Map<string, { ready: Promise<void>; name?: FolderName }>();

	constructor(private readonly db: FolderDb) {}

	public create(path: string, defaultName: FolderName): Promise<void> {
		return this.entries.get(path)?.ready ?? this.enqueue(path, () => this.insert(path, defaultName));
	}

	public setName(path: string, name: FolderName): Promise<void> {
		const entry = this.entries.get(path);
		if (entry && JSON.stringify(entry.name) === JSON.stringify(name)) return entry.ready;

		return this.enqueue(path, async () => {
			const obj = await this.db.getObjectAsync(path);
			if (!obj) return this.insert(path, name);
			if (obj.type === "folder" && JSON.stringify(obj.common.name) !== JSON.stringify(name)) {
				await this.db.extendObject(path, { common: { name } });
			}
		}, name);
	}

	private async insert(path: string, name: FolderName): Promise<void> {
		await this.db.setObjectNotExistsAsync(path, { type: "folder", common: { name }, native: {} });
	}

	private enqueue(path: string, write: () => Promise<void>, name?: FolderName): Promise<void> {
		const previous = this.entries.get(path)?.ready ?? Promise.resolve();
		const ready = previous.then(write).catch((error: unknown) => {
			if (this.entries.get(path)?.ready === ready) this.entries.delete(path);
			throw error;
		});
		this.entries.set(path, { ready, name });
		return ready;
	}

	public onChange(path: string, obj: ioBroker.Object | null | undefined): void {
		if (obj) {
			const entry = this.entries.get(path);
			// Keep the queue intact even if a notification arrives during a rename.
			if (entry?.name !== undefined && (obj.type !== "folder" || JSON.stringify(entry.name) !== JSON.stringify(obj.common.name))) {
				delete entry.name;
			}
			return;
		}

		const prefix = `${path}.`;
		for (const key of this.entries.keys()) {
			if (key === path || key.startsWith(prefix)) this.entries.delete(key);
		}
	}
}
