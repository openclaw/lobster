import test from "node:test";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

test("core imports and validates LLM calls without string code generation", async (t) => {
	const state = await mkdtemp(join(tmpdir(), "lobster-host-validation-"));
	t.after(() => rm(state, { recursive: true, force: true }));

	async function check(dir: string) {
		const assert: typeof import("node:assert/strict") = (await import("node:assert/strict"))
			.default;
		const packageName = "@clawdbot/lobster/core";
		const { createDefaultRegistry, runToolRequest, resumeToolRequest, withSchemaCompiler } =
			await import(packageName);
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
					env: { LOBSTER_STATE_DIR: dir, LOBSTER_CACHE_DIR: dir },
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
			withSchemaCompiler(
				() => assert.fail("compiled an output schema before validating the payload"),
				() => run({ "artifacts-json": '[{"text":7,"role":false}]', "output-schema": "{}" }),
			),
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

		const restricted = process.execArgv.includes("--disallow-code-generation-from-strings");
		if (!restricted) {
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

		const schema = { const: { answer: "YES" } };
		const modes: boolean[][] = [];
		const scopes = new Set<object>();
		const compile = (input, { scope, allErrors, addUsedSchema }) => {
			assert.deepEqual(input, schema);
			modes.push([allErrors, addUsedSchema]);
			scopes.add(scope);
			const validate = (value) => {
				const valid = value?.answer === input.const.answer;
				validate.errors = valid ? null : [{ instancePath: "/answer", message: "expected YES" }];
				return valid;
			};
			validate.errors = null;
			return validate;
		};
		const outputArgs = { "output-schema": JSON.stringify(schema), "max-validation-retries": 0 };
		response.result.output.data.answer = "no";
		await assert.rejects(
			withSchemaCompiler(compile, () => run(outputArgs)),
			/output failed schema validation: \/answer expected YES/,
		);
		response.result.output.data.answer = "YES";
		await withSchemaCompiler(compile, () => run(outputArgs));

		const ctx = { env: { LOBSTER_STATE_DIR: dir } };
		const pipeline = `ask --schema '${JSON.stringify(schema)}'`;
		const first = await withSchemaCompiler(compile, () => runToolRequest({ pipeline, ctx }));
		assert.equal(first.status, "needs_input");
		const token = first.requiresInput.resumeToken;
		const resume = (answer: string) =>
			withSchemaCompiler(compile, () => resumeToolRequest({ token, response: { answer }, ctx }));
		const rejected = await resume("no");
		assert.equal(rejected.ok, false);
		assert.match(rejected.error.message, /schema validation.*expected YES/);
		const accepted = await resume("YES");
		assert.equal(accepted.status, "ok");
		assert.deepEqual(accepted.output, [{ answer: "YES" }]);
		assert.equal(scopes.size, 2);
		assert.deepEqual(modes, [
			[true, true],
			[false, false],
		]);

		response = { ok: true, result: { output: { data: 7 } } };
		for (const source of ["run_state", "cache"]) {
			const before = calls;
			const saved = await run({
				prompt: source,
				"output-schema": '{"type":"integer"}',
				"state-key": source === "run_state" ? "saved" : "",
				"disable-cache": source === "run_state",
			});
			const replay = [];
			for await (const item of saved.output) replay.push(item);
			assert.equal(replay[0].output.data, 7);
			assert.equal(replay[0].source, restricted ? source : "test");
			assert.equal(calls - before, restricted ? 0 : 1);
		}
	}

	const program = `await (${check.toString()})(process.argv[1]);`;
	for (const flags of [[], ["--disallow-code-generation-from-strings"]]) {
		await promisify(execFile)(
			process.execPath,
			[...flags, "--input-type=module", "--eval", program, state],
			{ cwd: new URL("../..", import.meta.url) },
		);
	}
});
