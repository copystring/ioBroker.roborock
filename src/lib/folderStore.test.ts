import { describe, expect, it, vi } from "vitest";
import { FolderStore } from "./folderStore";

function setup() {
	const objects = new Map<string, { type: string; common: { name: string } }>();
	const db = {
		getObjectAsync: vi.fn(async (id: string) => objects.get(id)),
		setObjectNotExistsAsync: vi.fn(async (id: string, obj: { type: string; common: { name: string } }) => {
			if (!objects.has(id)) objects.set(id, obj);
		}),
		extendObject: vi.fn(async (id: string, patch: { common: { name: string } }) => {
			Object.assign(objects.get(id)!.common, patch.common);
		}),
	};
	return { db, objects, folders: new FolderStore(db as any) };
}

const path = "Devices.test.floors.1";

describe("FolderStore", () => {
	it("shares simultaneous and repeated creation without a preliminary read", async () => {
		const { folders, db, objects } = setup();
		await Promise.all(Array.from({ length: 100 }, () => folders.create(path, "Floor")));
		await folders.create(path, "Different default");
		expect(db.getObjectAsync).not.toHaveBeenCalled();
		expect(db.setObjectNotExistsAsync).toHaveBeenCalledTimes(1);
		expect(objects.get(path)?.common.name).toBe("Floor");
	});

	it("retries a rejected creation", async () => {
		const { folders, db } = setup();
		db.setObjectNotExistsAsync.mockRejectedValueOnce(new Error("offline"));
		await expect(folders.create(path, "Floor")).rejects.toThrow("offline");
		await folders.create(path, "Floor");
		expect(db.setObjectNotExistsAsync).toHaveBeenCalledTimes(2);
	});

	it("creates with the requested name and orders later renames", async () => {
		const { folders, db, objects } = setup();
		await folders.setName(path, "A");
		expect(objects.get(path)?.common.name).toBe("A");
		await Promise.all([folders.setName(path, "B"), folders.setName(path, "C")]);
		await folders.setName(path, "C");
		await folders.create(path, "Default");
		expect(objects.get(path)?.common.name).toBe("C");
		expect(db.extendObject).toHaveBeenCalledTimes(2);
		expect(db.getObjectAsync).toHaveBeenCalledTimes(3);
	});

	it.each(["device", "channel", "state"])("does not convert or rename a %s", async type => {
		const { folders, db, objects } = setup();
		objects.set(path, { type, common: { name: "Original" } });
		await folders.create(path, "Default");
		await folders.setName(path, "Changed");
		expect(objects.get(path)).toEqual({ type, common: { name: "Original" } });
		expect(db.extendObject).not.toHaveBeenCalled();
	});

	it("rechecks an explicit name after an external rename, not after its own notification", async () => {
		const { folders, objects, db } = setup();
		await folders.setName(path, "Floor");
		folders.onChange(path, objects.get(path) as ioBroker.Object);
		await folders.setName(path, "Floor");
		expect(db.getObjectAsync).toHaveBeenCalledTimes(1);
		objects.get(path)!.common.name = "Changed";
		folders.onChange(path, objects.get(path) as ioBroker.Object);
		await folders.setName(path, "Floor");
		expect(objects.get(path)?.common.name).toBe("Floor");
		expect(db.extendObject).toHaveBeenCalledTimes(1);
	});

	it("invalidates deleted branches without touching similar IDs", async () => {
		const { folders, db, objects } = setup();
		await folders.create(path, "Floor");
		await folders.create(path + "0", "Other");
		await folders.create(path + ".map", "Map");
		objects.delete(path);
		objects.delete(path + ".map");
		folders.onChange(path, null);
		await folders.create(path, "Floor");
		await folders.create(path + ".map", "Map");
		await folders.create(path + "0", "Other");
		expect(db.setObjectNotExistsAsync).toHaveBeenCalledTimes(5);
	});
});
