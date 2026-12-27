import { transform } from "esbuild";
import { defineConfig } from "vitest/config";

export default defineConfig({
	// Vite otherwise leaves standard decorators in the code executed by Node.
	plugins: [{
		name: "standard-decorators",
		enforce: "pre",
		async transform(code, id) {
			if (!id.endsWith(".ts") || id.includes("/node_modules/") || !/^\s*@/m.test(code)) return;
			return transform(code, { loader: "ts", target: "es2022", sourcefile: id, sourcemap: true });
		},
	}],
	test: {
		globals: false,
		environment: "node",
		coverage: {
			provider: "v8",
			reporter: ["text", "json", "html"],
			exclude: ["src/**/*.test.ts", "src/lib/mock/**", "src/www/**", "**/*.d.ts"],
			enabled: true,
			include: ["src/**/*.ts"],
			reportsDirectory: "./coverage"
		},
		typecheck: {
			enabled: true,
			checker: "tsc"
		},
		reporters: ["default"],
		silent: false,
		include: ["test/**/*.test.ts", "src/**/*.test.ts"],
		exclude: ["node_modules", "dist", ".idea", ".git", ".cache", "build", "src/www/**"]
	},
});
