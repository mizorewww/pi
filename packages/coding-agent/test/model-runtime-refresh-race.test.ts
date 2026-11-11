import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Api, InMemoryCredentialStore, type Model } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { ModelConfig } from "../src/core/model-config.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { InMemoryCodingAgentModelsStore } from "../src/core/models-store.ts";

function demoModel(id: string): Model<Api> {
	return {
		id,
		name: id,
		api: "demo-api",
		provider: "demo",
		baseUrl: "https://example.test",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 100,
	};
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

async function createRuntime(modelsPath: string | null = null) {
	const store = new InMemoryCodingAgentModelsStore();
	const runtime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath,
		modelsStore: store,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	return { runtime, store };
}

describe("ModelRuntime refresh races", () => {
	// #12030: a full refresh rebuilds every provider object. It must wait for an in-flight
	// provider-scoped refresh (e.g. an extension command's forced catalog refresh) instead of
	// aborting its network discovery and resolving as if nothing went wrong.
	it("a full refresh does not cancel an in-flight forced provider refresh (#12030)", async () => {
		const { runtime, store } = await createRuntime();
		const started = deferred();
		const gate = deferred();
		let aborted = false;
		runtime.registerProvider("demo", {
			name: "Demo",
			baseUrl: "https://example.test",
			api: "demo-api",
			models: [demoModel("demo-1")],
			apiKey: "demo-key",
			refreshModels: async (context) => {
				if (!context.allowNetwork) return [demoModel(context.stored?.models[0]?.id ?? "demo-1")];
				started.resolve();
				context.signal.addEventListener("abort", () => {
					aborted = true;
				});
				await gate.promise;
				if (context.signal.aborted) return [demoModel("demo-1")];
				await context.publish({ persist: { models: [demoModel("fresh")] } });
				return [demoModel("fresh")];
			},
		});

		const scoped = runtime.refresh({ providers: ["demo"], force: true, allowNetwork: true });
		await started.promise;
		const full = runtime.refresh({ allowNetwork: false });
		gate.resolve();
		const [scopedResult] = await Promise.all([scoped, full]);

		expect(aborted).toBe(false);
		expect(scopedResult.aborted).toBe(false);
		expect(scopedResult.errors.size).toBe(0);
		// The scoped refresh's catalog survives the subsequent provider rebuild,
		// both persisted and in the live provider list.
		expect((await store.read("demo"))?.models[0]?.id).toBe("fresh");
		expect(runtime.getModel("demo", "fresh")?.id).toBe("fresh");
	});

	it("an aborted full refresh stops waiting without wiping live catalogs (#12030)", async () => {
		const { runtime, store } = await createRuntime();
		const started = deferred();
		const gate = deferred();
		runtime.registerProvider("demo", {
			name: "Demo",
			baseUrl: "https://example.test",
			api: "demo-api",
			models: [demoModel("demo-1")],
			apiKey: "demo-key",
			refreshModels: async (context) => {
				if (!context.allowNetwork) return [demoModel(context.stored?.models[0]?.id ?? "demo-1")];
				started.resolve();
				await gate.promise;
				if (context.signal.aborted) return [demoModel("demo-1")];
				await context.publish({ persist: { models: [demoModel("fresh")] } });
				return [demoModel("fresh")];
			},
		});

		const scoped = runtime.refresh({ providers: ["demo"], force: true, allowNetwork: true });
		await started.promise;
		const controller = new AbortController();
		const full = runtime.refresh({ allowNetwork: false, signal: controller.signal });
		// Let the full refresh enter its wait on the scoped refresh.
		await new Promise((resolve) => setImmediate(resolve));
		controller.abort();
		const fullResult = await full;
		expect(fullResult.aborted).toBe(true);

		gate.resolve();
		const scopedResult = await scoped;
		expect(scopedResult.errors.size).toBe(0);
		expect((await store.read("demo"))?.models[0]?.id).toBe("fresh");
		// The aborted full refresh must not rebuild providers into unhydrated closures.
		expect(runtime.getModel("demo", "fresh")?.id).toBe("fresh");
	});

	it("a scoped refresh starting during a background full refresh is not cancelled (#12030)", async () => {
		const dir = await mkdtemp(join(tmpdir(), "pi-model-runtime-"));
		// A real modelsPath makes ModelConfig.load perform async file I/O. Gate the
		// background full refresh's first load on the scoped refresh's network phase so
		// the post-load race window is exercised deterministically.
		const { runtime, store } = await createRuntime(join(dir, "models.json"));
		const started = deferred();
		const originalLoad = ModelConfig.load.bind(ModelConfig);
		let firstLoad = true;
		const loadSpy = vi.spyOn(ModelConfig, "load").mockImplementation(async (path) => {
			if (firstLoad) {
				firstLoad = false;
				await started.promise;
			}
			return originalLoad(path);
		});
		try {
			let aborted = false;
			runtime.registerProvider("demo", {
				name: "Demo",
				baseUrl: "https://example.test",
				api: "demo-api",
				models: [demoModel("demo-1")],
				apiKey: "demo-key",
				refreshModels: async (context) => {
					if (!context.allowNetwork) return [demoModel(context.stored?.models[0]?.id ?? "demo-1")];
					started.resolve();
					context.signal.addEventListener("abort", () => {
						aborted = true;
					});
					await new Promise((resolve) => setImmediate(resolve));
					if (context.signal.aborted) return [demoModel("demo-1")];
					await context.publish({ persist: { models: [demoModel("fresh")] } });
					return [demoModel("fresh")];
				},
			});

			const scopedResult = await runtime.refresh({ providers: ["demo"], force: true, allowNetwork: true });
			expect(aborted).toBe(false);
			expect(scopedResult.errors.size).toBe(0);
			await runtime.refresh({ allowNetwork: false });
			expect((await store.read("demo"))?.models[0]?.id).toBe("fresh");
			expect(runtime.getModel("demo", "fresh")?.id).toBe("fresh");
		} finally {
			loadSpy.mockRestore();
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("back-to-back scoped refreshes report supersession and the newer one wins (#12030)", async () => {
		const { runtime, store } = await createRuntime();
		const started = deferred();
		const gate = deferred();
		let calls = 0;
		runtime.registerProvider("demo", {
			name: "Demo",
			baseUrl: "https://example.test",
			api: "demo-api",
			models: [demoModel("demo-1")],
			apiKey: "demo-key",
			refreshModels: async (context) => {
				if (!context.allowNetwork) return [demoModel(context.stored?.models[0]?.id ?? "demo-1")];
				calls++;
				if (calls === 1) {
					started.resolve();
					await gate.promise;
					if (context.signal.aborted) return [demoModel("demo-1")];
					await context.publish({ persist: { models: [demoModel("first")] } });
					return [demoModel("first")];
				}
				await context.publish({ persist: { models: [demoModel("second")] } });
				return [demoModel("second")];
			},
		});

		const first = runtime.refresh({ providers: ["demo"], force: true, allowNetwork: true });
		await started.promise;
		const second = runtime.refresh({ providers: ["demo"], force: true, allowNetwork: true });
		gate.resolve();
		const [firstResult, secondResult] = await Promise.all([first, second]);

		expect(firstResult.errors.get("demo")?.message).toMatch(/superseded/);
		expect(secondResult.errors.size).toBe(0);
		expect((await store.read("demo"))?.models[0]?.id).toBe("second");
		expect(runtime.getModel("demo", "second")?.id).toBe("second");
	});

	it("a provider availability pass started during a full refresh cannot overwrite the newer catalog (#12030)", async () => {
		const { runtime } = await createRuntime();
		const catalogRead = deferred();
		const firstCheck = deferred();
		const authGate = deferred();
		let current = [demoModel("demo-1")];
		let armSlowCheck = false;
		let slowCheckCalls = 0;
		runtime.registerNativeProvider({
			id: "demo",
			name: "demo",
			auth: {
				apiKey: {
					name: "API key",
					login: async () => ({ type: "api_key", key: "demo-key" }),
					check: async ({ credential }) => {
						if (armSlowCheck) {
							slowCheckCalls++;
							// Call 1 is getAvailable("demo")'s auth check before getModels(); let it
							// finish so the pass reads demo-1. Call 2 is checkAuth("demo")'s own
							// check; stall it until after the full refresh commits.
							if (slowCheckCalls === 2) {
								await catalogRead.promise;
								firstCheck.resolve();
								await authGate.promise;
							}
						}
						return credential ? { type: "api_key", source: "stored" } : undefined;
					},
					resolve: async ({ credential }) =>
						credential ? { auth: { apiKey: credential.key }, source: "stored" } : undefined,
				},
			},
			getModels: () => {
				if (slowCheckCalls >= 1) catalogRead.resolve();
				return current;
			},
			stream: () => {
				throw new Error("unused");
			},
			streamSimple: () => {
				throw new Error("unused");
			},
		});
		await runtime.refresh({ allowNetwork: false, providers: ["demo"] });
		await runtime.login("demo", "api_key", { prompt: async () => "unused", notify: () => {} });

		armSlowCheck = true;
		// Gate the full refresh's config load so the login's availability pass starts
		// while the full refresh is already in flight, reads the current catalog
		// (demo-1), then stalls in checkAuth until after the full refresh commits.
		const fullLoad = deferred();
		const originalLoad = ModelConfig.load.bind(ModelConfig);
		const loadSpy = vi.spyOn(ModelConfig, "load").mockImplementation(async (path) => {
			await fullLoad.promise;
			return originalLoad(path);
		});
		try {
			const full = runtime.refresh({ allowNetwork: false });
			const login = runtime.login("demo", "api_key", { prompt: async () => "unused", notify: () => {} });
			await firstCheck.promise;
			current = [demoModel("fresh")];
			fullLoad.resolve();
			await full;
			authGate.resolve();
			await login;
		} finally {
			loadSpy.mockRestore();
		}

		expect(runtime.hasConfiguredAuth("demo")).toBe(true);
		expect(runtime.getAvailableSnapshot().some((model) => model.provider === "demo" && model.id === "fresh")).toBe(
			true,
		);
	});
});
