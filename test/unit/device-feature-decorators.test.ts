import { expect, it } from "vitest";
import { BaseDeviceFeatures } from "../../src/lib/features/baseDeviceFeatures";
import { Feature } from "../../src/lib/features/features.enum";

it("initializes inherited device features independently for each handler", () => {
	class Washer {
		@BaseDeviceFeatures.DeviceFeature(Feature.MopWash)
		wash(): void {}
	}
	class Dryer extends Washer {
		@BaseDeviceFeatures.DeviceFeature(Feature.MopDry)
		dry(): void {}
	}
	const registry = (handler: Washer): Map<Feature, string> => Reflect.get(handler, BaseDeviceFeatures.FEATURE_METADATA_KEY);
	const first = registry(new Dryer());
	expect(first.get(Feature.MopWash)).toBe("wash");
	expect(first.get(Feature.MopDry)).toBe("dry");
	expect(registry(new Washer()).has(Feature.MopDry)).toBe(false);
	expect(registry(new Dryer())).not.toBe(first);
});
