import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

test("core imports and validates LLM calls without string code generation", async () => {
	async function check() {
		const assert: typeof import("node:assert/strict") = (await import("node:assert/strict"))
			.default;
		const packageName = "@clawdbot/lobster/core";
		const { createDefaultRegistry } = await import(packageName);
		const registry = createDefaultRegistry();
		const command = registry.get("llm.invoke");
		let calls = 0;
		let response: any = { ok: true, result: { output: { data: { answer: "YES" } } } };
		const run = (extra = {}) =>
			command.run({
				input: (async function* () {})(),
				args: {
					_: [],
					provider: "pi",
					prompt: "🦞",
					"disable-cache": true,
					...extra,
				},
				ctx: {
					env: {},
					registry,
					llmAdapters: {
						pi: {
							source: "test",
							async invoke() {
								calls += 1;
								return response;
							},
						},
					},
				},
			});

		await assert.rejects(
			run({ "artifacts-json": '[{"text":7,"role":false}]' }),
			/payload invalid: data\/artifacts\/0\/role must be string, data\/artifacts\/0\/text must be string/,
		);
		assert.equal(calls, 0);
		response = { ok: true, result: { output: { text: 7 } } };
		await assert.rejects(run(), /received invalid response envelope/);
		response = { ok: true, result: { output: { data: { answer: "YES" }, extra: true } } };
		const result = await run();
		const items = [];
		for await (const item of result.output) items.push(item);
		assert.deepEqual(items[0].output.data, { answer: "YES" });

		if (!process.execArgv.includes("--disallow-code-generation-from-strings")) {
			const args = {
				"output-schema": JSON.stringify({
					type: "object",
					properties: { answer: { type: "string", pattern: "^[A-Z]+$" } },
					required: ["answer"],
					additionalProperties: false,
				}),
				"max-validation-retries": 0,
			};
			await run(args);
			response.result.output.data.answer = "no";
			await assert.rejects(run(args), /output failed schema validation:.*pattern/);
		}
	}

	for (const flags of [[], ["--disallow-code-generation-from-strings"]]) {
		await promisify(execFile)(
			process.execPath,
			[...flags, "--input-type=module", "--eval", `await (${check.toString()})();`],
			{ cwd: new URL("../..", import.meta.url) },
		);
	}
});
