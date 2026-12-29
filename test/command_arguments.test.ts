import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { parsePipeline } from "../src/parser.js";
import { decodeResumeToken } from "../src/resume.js";
import { Lobster, exec } from "../src/sdk/index.js";
import { readStateJsonWithLock, writeStateJson } from "../src/state/store.js";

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

for (const { stage, argv, options = {} } of [
	{ stage: "git push --dry-run", argv: ["git", "push", "--dry-run"] },
	{ stage: "git log --oneline -1", argv: ["git", "log", "--oneline", "-1"] },
	{ stage: "git log --format=%h main", argv: ["git", "log", "--format=%h", "main"] },
	{ stage: "tool --name '' tail", argv: ["tool", "--name", "", "tail"] },
	{ stage: "tool --tag a --tag b", argv: ["tool", "--tag", "a", "--tag", "b"] },
	{ stage: "git checkout -- file", argv: ["git", "checkout", "--", "file"] },
	{ stage: "--json tool --all", argv: ["tool", "--all"], options: { json: true } },
	{ stage: "tool --all --json", argv: ["tool", "--all"], options: { json: true } },
	{ stage: "cat --stdin json", argv: ["cat"], options: { stdin: "json" } },
	{ stage: "cat --stdin=jsonl -", argv: ["cat", "-"], options: { stdin: "jsonl" } },
	{ stage: "--shell 'tool --all'", argv: [], options: { shell: "tool --all" } },
	{ stage: "--unknown value tool", argv: ["tool"], options: { unknown: "value" } },
	{ stage: "'tool one' --all", argv: ["tool one"], options: { all: true } },
	{ stage: "'my tool' one --all", argv: ["my tool", "one", "--all"] },
]) {
	test(`exec ${stage} keeps command options apart from its own`, () => {
		assert.deepEqual(parsePipeline(`exec ${stage}`)[0].args, { _: argv, ...options });
	});
}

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

for (const edited of [false, true]) {
	test(`resume ${edited ? "rejects an edited" : "accepts an unchanged"} pipeline paused before exec passed options`, async () => {
		const dir = await mkdtemp(path.join(tmpdir(), "lobster-exec-resume-"));
		const env = { ...process.env, LOBSTER_STATE_DIR: path.join(dir, "state") };
		const file = path.join(dir, "paused.lobster");
		const save = (word: string) =>
			writeFile(
				file,
				JSON.stringify({
					name: "paused",
					steps: [{ id: "run", pipeline: `ask | exec echo ${word} --extra` }],
				}),
			);
		try {
			await save("ready");
			const lobster = async (...args: string[]) => {
				const child = await runFile(process.execPath, ["bin/lobster.js", ...args], { env }).catch(
					(error) => error,
				);
				return JSON.parse(child.stdout);
			};
			const paused = await lobster("run", "--mode", "tool", "--file", file);
			const token = paused.requiresInput.resumeToken;

			// Lobster 2026.12.1 saved the ignored option as an exec argument.
			const key = decodeResumeToken(token).stateKey;
			const state = (await readStateJsonWithLock({ env, key })) as any;
			state.pipelineInput.pipeline[1].args = { _: ["echo", "ready"], extra: true };
			await writeStateJson({ env, key, value: state });
			if (edited) await save("edited");

			const response = JSON.stringify({ decision: "approve" });
			const resumed = await lobster("resume", "--token", token, "--response-json", response);
			if (edited) assert.match(resumed.error.message, /pipeline changed since input request/);
			else assert.deepEqual(resumed.output, ["ready"]);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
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
