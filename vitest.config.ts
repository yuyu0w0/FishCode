import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		environment: "node",
		include: ["test/{config,model,tool-runtime,tools,agent,context,session,cli,integration}/**/*.test.ts"],
		exclude: ["test/**/*.live.test.ts", "test/**/*.e2e.test.ts"],
		watch: false,
		restoreMocks: true,
		unstubEnvs: true,
	},
});
