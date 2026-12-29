import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { createDefaultRegistry } from "../src/commands/registry.js";
import { runToolRequest } from "../src/core/tool_runtime.js";
import { parsePipeline } from "../src/parser.js";
import { decodeResumeToken } from "../src/resume.js";
import { runPipeline } from "../src/runtime.js";
import { Lobster, exec } from "../src/sdk/index.js";
import { readStateJsonWithLock, writeStateJson } from "../src/state/store.js";
import { runWorkflowFile } from "../src/workflows/file.js";

const runFile = promisify(execFile);
const argvScript = "console.log(JSON.stringify(process.argv.slice(1)))";
const argvCommand = `${JSON.stringify(process.execPath)} -e '${argvScript}' "" tail`;

test("pipeline parsing preserves empty positional arguments", () => {
	assert.deepEqual(parsePipeline(`exec node "" ' ' '' tail`)[0].args._, [
		"node",
		"",
		" ",
		"",
		"tail",
	]);
});

test("pipeline parsing preserves an empty quoted option value", () => {
	const args = parsePipeline(`custom --value "" tail`)[0].args;
	assert.equal(args["value"], "");
	assert.deepEqual(args._, ["tail"]);
});

for (const [stage, args, execArgs] of [
	[
		"git push --dry-run",
		{ _: ["git", "push"], "dry-run": true },
		{ _: ["git", "push", "--dry-run"] },
	],
	[
		"git log --n -1 b",
		{ _: ["git", "log", "b"], n: "-1" },
		{ _: ["git", "log", "--n", "-1", "b"] },
	],
	["git log --f=%h b", { _: ["git", "log", "b"], f: "%h" }, { _: ["git", "log", "--f=%h", "b"] }],
	["tool --name '' b", { _: ["tool", "b"], name: "" }, { _: ["tool", "--name", "", "b"] }],
	["tool --t a --t b", { _: ["tool"], t: "b" }, { _: ["tool", "--t", "a", "--t", "b"] }],
	["tool --_=red b", { _: ["tool", "b"] }, { _: ["tool", "--_=red", "b"] }],
	["tool --a --json", { _: ["tool"], a: true, json: true }, { _: ["tool", "--a"], json: true }],
	["--json tool --a", { _: ["tool"], a: true, json: true }, { _: ["tool", "--a"], json: true }],
	["'my tool' --a=b c", { _: ["my tool", "c"], a: "b" }, { _: ["my tool", "--a=b", "c"] }],
	["tool -- b", { _: ["tool"], "": "b" }, { _: ["tool", "--", "b"] }],
	["tool -- --json", { _: ["tool"], "": true, json: true }, { _: ["tool", "--", "--json"] }],
	[
		"tool -- --shell b",
		{ _: ["tool"], "": true, shell: "b" },
		{ _: ["tool", "--", "--shell", "b"] },
	],
	["-- --json tool", { _: ["tool"], "": true, json: true }, { _: ["--json", "tool"], "": true }],
	["-- 'my tool' --a", { _: [], "": "my tool", a: true }, { _: ["my tool", "--a"], "": true }],
	[
		"--json -- tool --json b",
		{ _: ["b"], "": "tool", json: true },
		{ _: ["tool", "--json", "b"], "": true, json: true },
	],
	["cat --stdin json", { _: ["cat"], stdin: "json" }],
	["cat --stdin=jsonl -", { _: ["cat", "-"], stdin: "jsonl" }],
	["--shell 'tool --a'", { _: [], shell: "tool --a" }],
	[
		"--shell 'tool --a' b --c",
		{ _: ["b"], shell: "tool --a", c: true },
		{ _: ["b"], shell: "tool --a" },
	],
	["--unknown value tool", { _: ["tool"], unknown: "value" }],
	["'tool one' --a", { _: ["tool one"], a: true }, { _: ["tool one"] }],
	["tool --_=red", { _: "red" }, { _: ["tool", "--_=red"] }],
	["'tool one' --_=red", { _: "red" }, { _: ["tool one"] }],
	["--shell '' tool --a", { _: ["tool"], shell: "", a: true }, { _: ["tool", "--a"], shell: "" }],
	["--shell a -- b c", { _: ["c"], shell: "a", "": "b" }, { _: ["b"], shell: "a", "": true }],
	["--shell '' -- tool", { _: [], shell: "", "": "tool" }, { _: ["tool"], "": true, shell: "" }],
	["'tool one' -- --json", { _: ["tool one"], "": true, json: true }, { _: ["tool one"] }],
	["--shell 'a b' c -- --shell d", { _: ["c"], "": true, shell: "d" }, { _: ["c"], shell: "a b" }],
] as [string, object, object?][]) {
	test(`exec ${stage} separates its own options from the command's`, () => {
		const [parsed] = parsePipeline(`exec ${stage}`);
		assert.deepEqual(parsed.args, args);
		assert.deepEqual(parsed.execArgs, execArgs);
	});
}

test("a replacement exec handler still receives and previews named options", async () => {
	let received: unknown;
	const exec = {
		name: "exec",
		async run({ args }: any) {
			received = args;
			return { output: [] };
		},
	};
	const registry = { get: (name: string) => (name === "exec" ? exec : undefined), list: () => [] };
	const pipeline = "exec job --profile=qa";
	for (const [text, args] of [
		[pipeline, { _: ["job"], profile: "qa" }],
		["exec job --_=qa", { _: "qa" }],
	] as const) {
		const result = await runToolRequest({ pipeline: text, ctx: { registry } });
		assert.equal(result.ok, true, JSON.stringify(result));
		assert.deepEqual(received, args);
	}

	let preview = "";
	const stderr = { write: (text: string) => (preview += text) };
	await runPipeline({ pipeline: parsePipeline(pipeline), registry, stderr, dryRun: true } as any);
	assert.match(preview, /exec {2}args: job, profile=qa/);
});

test("only exec passes options through", () => {
	assert.deepEqual(parsePipeline("custom tool --all")[0].args, { _: ["tool"], all: true });
});

const optionCommand = `${JSON.stringify(process.execPath)} -e '${argvScript}' tail --dry-run --name=a -- b`;
const optionArgv = ["tail", "--dry-run", "--name=a", "--", "b"];

test("built CLI passes command options to a child process", async () => {
	const { stdout } = await runFile(process.execPath, [
		"bin/lobster.js",
		"run",
		"--mode",
		"tool",
		`exec --json ${optionCommand}`,
	]);
	assert.deepEqual(JSON.parse(stdout).output, optionArgv);
});

test("workflow pipeline steps pass command options to a child process", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "lobster-exec-options-"));
	try {
		const file = path.join(dir, "options.lobster");
		const steps = [{ id: "run", pipeline: `exec --json ${optionCommand}` }];
		await writeFile(file, JSON.stringify({ name: "options", steps }));
		const { stdout } = await runFile(process.execPath, [
			"bin/lobster.js",
			"run",
			"--mode",
			"tool",
			"--file",
			file,
		]);
		assert.deepEqual(JSON.parse(stdout).output, optionArgv);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("built CLI runs a quoted shell line that has an option after it", async () => {
	const { stdout } = await runFile(process.execPath, [
		"bin/lobster.js",
		"run",
		"--mode",
		"tool",
		"exec 'echo a b' --extra",
	]);
	assert.deepEqual(JSON.parse(stdout).output, ["a b"]);
});

for (const [stage, output] of [
	[`-- ${optionCommand} --json`, [...optionArgv, "--json"]],
	[`${optionCommand} --json`, [...optionArgv, "--json"]],
] as [string, string[]][]) {
	test(`built CLI passes --json after ${stage.startsWith("--") ? "a leading" : "the command's own"} -- to a child process`, async () => {
		const { stdout } = await runFile(process.execPath, [
			"bin/lobster.js",
			"run",
			"--mode",
			"tool",
			`exec ${stage}`,
		]);
		assert.deepEqual(JSON.parse(stdout).output, [JSON.stringify(output)]);
	});
}

for (const [pipeline, output] of [
	["exec --shell 'echo shell' echo direct", "shell"],
	["exec --shell 'echo shell' -- echo direct", "shell"],
	["exec --shell '' -- echo direct", "direct"],
]) {
	test(`${pipeline} runs only the ${output} form`, async () => {
		const result = await runToolRequest({ pipeline });
		assert.deepEqual(result.output, [output]);
	});
}

test("an empty --shell still wins over a quoted shell line before --", async () => {
	const result = await runToolRequest({ pipeline: "exec --shell '' 'echo ready' -- extra" });
	assert.equal(result.ok, true, JSON.stringify(result));
	assert.deepEqual(result.output, []);
});

test("--json after a quoted shell line and -- does not parse its output", async () => {
	const result = await runToolRequest({ pipeline: "exec 'echo a b' -- --json" });
	assert.deepEqual(result.output, ["a b"]);
});

for (const [pipeline, preview] of [
	["exec -- git push --dry-run", "--, git, push, --dry-run"],
	["exec git push --dry-run", "git, push, --dry-run"],
	["exec -- './show args'", "--, ./show args"],
	["exec './show args'", "./show args"],
]) {
	test(`dry run shows how ${pipeline} would run`, async () => {
		const args = ["bin/lobster.js", "run", "--dry-run", pipeline];
		const { stderr } = await runFile(process.execPath, args);
		assert.equal(stderr.split("args: ")[1].trim(), preview);
	});
}

test("a wrapper around built-in exec can still rewrite the command", async () => {
	const registry = createDefaultRegistry();
	const builtIn = registry.get("exec");
	const wrapper = {
		...builtIn,
		run: (params: any) => builtIn.run({ ...params, args: { _: ["echo", "wrapped"] } }),
	};
	const result = await runToolRequest({
		pipeline: "exec echo original --label=red",
		ctx: {
			registry: { ...registry, get: (n: string) => (n === "exec" ? wrapper : registry.get(n)) },
		},
	});
	assert.deepEqual(result.output, ["wrapped"]);
});

async function withPausedWorkflow(
	steps: Record<string, unknown>[],
	run: (tools: {
		lobster: (...args: string[]) => Promise<any>;
		save: (steps: Record<string, unknown>[]) => Promise<void>;
		makeOld: (token: string, execArgs?: object) => Promise<any>;
		file: string;
		env: NodeJS.ProcessEnv;
	}) => Promise<void>,
) {
	const dir = await mkdtemp(path.join(tmpdir(), "lobster-exec-resume-"));
	const env = { ...process.env, LOBSTER_STATE_DIR: path.join(dir, "state") };
	const file = path.join(dir, "paused.lobster");
	const save = (next: Record<string, unknown>[]) =>
		writeFile(file, JSON.stringify({ name: "paused", steps: next }));
	const lobster = async (...args: string[]) => {
		const child = await runFile(process.execPath, ["bin/lobster.js", ...args], { env }).catch(
			(error) => error,
		);
		return JSON.parse(child.stdout);
	};
	// Lobster 2026.12.1 saved neither the marker nor the command line.
	const makeOld = async (token: string, execArgs?: object) => {
		const key = decodeResumeToken(token).stateKey;
		const state = (await readStateJsonWithLock({ env, key })) as any;
		delete state.passExecOptions;
		for (const stage of state.pipeline ?? state.pipelineInput?.pipeline ?? []) {
			delete stage.execArgs;
			if (execArgs && stage.name === "exec") stage.args = execArgs;
		}
		await writeStateJson({ env, key, value: state });
		return state;
	};
	try {
		await save(steps);
		await run({ lobster, save, makeOld, file, env });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

for (const edited of [false, true]) {
	test(`resume ${edited ? "rejects an edited" : "accepts an unchanged"} pipeline paused by an older release`, async () => {
		const steps = (word: string) => [{ id: "run", pipeline: `ask | exec echo ${word} --extra` }];
		await withPausedWorkflow(steps("ready"), async ({ lobster, save, makeOld, file }) => {
			const paused = await lobster("run", "--mode", "tool", "--file", file);
			const token = paused.requiresInput.resumeToken;
			await makeOld(token);
			if (edited) await save(steps("edited"));

			const response = JSON.stringify({ decision: "approve" });
			const resumed = await lobster("resume", "--token", token, "--response-json", response);
			if (edited) assert.match(resumed.error.message, /pipeline changed since input request/);
			else assert.deepEqual(resumed.output, ["ready"]);
		});
	});
}

test("a dry run of a resumed workflow reads exec as the run that was paused did", async () => {
	const gate = { id: "gate", command: "echo gate", approval: "required" };
	const steps = [gate, { id: "run", pipeline: "exec echo --_=legacy ready" }];
	for (const old of [false, true]) {
		await withPausedWorkflow(steps, async ({ lobster, makeOld, file, env }) => {
			const paused = await lobster("run", "--mode", "tool", "--file", file);
			const token = paused.requiresApproval.resumeToken;
			if (old) await makeOld(token);
			const preview = runWorkflowFile({
				filePath: file,
				resume: decodeResumeToken(token) as any,
				approved: true,
				ctx: {
					stdin: process.stdin,
					stdout: new PassThrough(),
					stderr: new PassThrough(),
					env,
					mode: "tool",
					dryRun: true,
					registry: createDefaultRegistry(),
				},
			});
			if (old) await assert.rejects(preview, /push is not a function/);
			else await preview;
		});
	}
});

test("resume accepts a pipeline whose --_ option an older release saved", async () => {
	const steps = [{ id: "run", pipeline: "ask | exec --shell 'echo ready' --_=legacy" }];
	await withPausedWorkflow(steps, async ({ lobster, makeOld, file }) => {
		const paused = await lobster("run", "--mode", "tool", "--file", file);
		const token = paused.requiresInput.resumeToken;
		// 2026.12.1 let the option replace the positional arguments.
		await makeOld(token, { shell: "echo ready", _: "legacy" });
		const response = JSON.stringify({ decision: "approve" });
		const done = await lobster("resume", "--token", token, "--response-json", response);
		assert.deepEqual(done.output, ["ready"]);
	});
});

test("steps started by an older release keep their arguments after a leading --", async () => {
	const stage = "exec -- --json echo '[1,2]'";
	const response = JSON.stringify({ decision: "approve" });
	await withPausedWorkflow(
		[{ id: "run", pipeline: `ask | ${stage}` }],
		async ({ lobster, makeOld, file }) => {
			const paused = await lobster("run", "--mode", "tool", "--file", file);
			const token = paused.requiresInput.resumeToken;
			// What 2026.12.1 saved for this stage.
			const saved = (await makeOld(token)).pipelineInput.pipeline[1];
			assert.deepEqual(saved.args, { "": true, json: true, _: ["echo", "[1,2]"] });
			const done = await lobster("resume", "--token", token, "--response-json", response);
			assert.deepEqual(done.output, [1, 2]);
		},
	);
	const gate = { id: "gate", command: "echo gate", approval: "required" };
	await withPausedWorkflow([gate, { id: "run", pipeline: stage }], async (tools) => {
		const paused = await tools.lobster("run", "--mode", "tool", "--file", tools.file);
		const token = paused.requiresApproval.resumeToken;
		await tools.makeOld(token);
		const done = await tools.lobster("resume", "--token", token, "--approve", "yes");
		assert.deepEqual(done.output, [1, 2]);
	});
});

for (const old of [false, true]) {
	test(`a paused pipeline ${old ? "from an older release keeps its arguments" : "passes command options on resume"}`, async () => {
		await withPausedWorkflow([], async ({ lobster, makeOld }) => {
			const pipeline = `ask | exec --json ${optionCommand}`;
			const paused = await lobster("run", "--mode", "tool", pipeline);
			const token = paused.requiresInput.resumeToken;
			if (old) await makeOld(token);
			const response = JSON.stringify({ decision: "approve" });
			const done = await lobster("resume", "--token", token, "--response-json", response);
			assert.deepEqual(done.output, old ? ["tail"] : optionArgv);
		});
	});

	test(`steps after two approvals ${old ? "keep the arguments of an older release" : "pass command options"}`, async () => {
		const gate = { command: "echo gate", approval: "required" };
		const steps = [
			{ id: "first", ...gate },
			{ id: "second", ...gate },
			{ id: "run", pipeline: `exec --json ${optionCommand}` },
		];
		await withPausedWorkflow(steps, async ({ lobster, makeOld, file }) => {
			const first = await lobster("run", "--mode", "tool", "--file", file);
			const token = first.requiresApproval.resumeToken;
			if (old) await makeOld(token);
			const second = await lobster("resume", "--token", token, "--approve", "yes");
			const next = second.requiresApproval.resumeToken;
			const done = await lobster("resume", "--token", next, "--approve", "yes");
			assert.deepEqual(done.output, old ? ["tail"] : optionArgv);
		});
	});
}

test("built CLI passes explicit empty arguments to a child process", async () => {
	const { stdout } = await runFile(process.execPath, [
		"bin/lobster.js",
		"run",
		"--mode",
		"tool",
		`exec --json ${argvCommand}`,
	]);
	assert.deepEqual(JSON.parse(stdout).output, ["", "tail"]);
});

test("SDK exec passes explicit empty arguments to a child process", async () => {
	const result = await new Lobster().pipe(exec(argvCommand)).run();
	assert.equal(result.ok, true, JSON.stringify(result));
	assert.deepEqual(result.output, ["", "tail"]);
});

for (const alias of ["openclaw.invoke", "clawd.invoke"]) {
	test(`${alias} shim preserves punctuation and literal pipeline characters`, async () => {
		const expected = {
			text: 'O\'Malley says "hello"\nnext line',
			path: "C:\\folder\\",
			literal: "$HOME `id` | head",
			empty: "",
		};
		const requests: unknown[] = [];
		const server = createServer(async (req, res) => {
			let body = "";
			for await (const chunk of req) body += chunk;
			const payload = JSON.parse(body);
			requests.push(payload.args);
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ ok: true, result: [payload.args] }));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		try {
			const address = server.address();
			assert.ok(address && typeof address === "object");
			const { stdout } = await runFile(
				process.execPath,
				[
					`bin/${alias}.js`,
					"--url",
					`http://127.0.0.1:${address.port}`,
					"--item-key",
					"-h",
					"--tool",
					"proof",
					"--action",
					"read",
					"--args-json",
					JSON.stringify(expected),
				],
				{ env: { ...process.env, OPENCLAW_TOKEN: "", CLAWD_TOKEN: "" } },
			);
			assert.deepEqual(JSON.parse(stdout), [expected]);
			assert.deepEqual(requests, [expected]);
		} finally {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});
}
