import test, { after } from "node:test";
import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import path from "node:path";
import os from "node:os";

import { createDefaultRegistry } from "../src/commands/registry.js";
import { decodeResumeToken } from "../src/resume.js";
import { runWorkflowFile } from "../src/workflows/file.js";

test("workflow file exposes args as LOBSTER_ARG_* env vars (safe for quotes)", async () => {
	const workflow = {
		name: "args-env",
		args: {
			text: { default: "" },
			__edge__key__: { default: "" },
		},
		steps: [
			{
				id: "echo",
				// Avoid embedding the arg into the shell command; read from env instead.
				command:
					'node -e "process.stdout.write(JSON.stringify({text: process.env.LOBSTER_ARG_TEXT, edge: process.env.LOBSTER_ARG_EDGE_KEY}))"',
			},
		],
	};

	const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lobster-workflow-args-env-"));
	const stateDir = path.join(tmpDir, "state");
	const filePath = path.join(tmpDir, "workflow.lobster");
	await fsp.writeFile(filePath, JSON.stringify(workflow, null, 2), "utf8");

	const env = { ...process.env, LOBSTER_STATE_DIR: stateDir };
	const text = 'hello "world" $HOME `backticks` $(whoami)';
	const edge = "preserved";

	const result = await runWorkflowFile({
		filePath,
		args: { text, __edge__key__: edge },
		ctx: {
			stdin: process.stdin,
			stdout: process.stdout,
			stderr: process.stderr,
			env,
			mode: "tool",
		},
	});

	assert.equal(result.status, "ok");
	assert.deepEqual(result.output, [{ text, edge }]);
});

const toolContext = (dir: string) => ({
	stdin: process.stdin,
	stdout: process.stdout,
	stderr: process.stderr,
	env: { ...process.env, LOBSTER_STATE_DIR: path.join(dir, "state") },
	mode: "tool" as const,
	registry: createDefaultRegistry(),
});
const printEnv = (names: string[]) =>
	`node -e "process.stdout.write(JSON.stringify([${names.map((key) => `process.env.${key}`).join(",")}]))"`;
const echoStdin = `node -e "process.stdin.pipe(process.stdout)"`;
const childWorkflow = fsp
	.mkdtemp(path.join(os.tmpdir(), "lobster-child-arg-"))
	.then(async (dir) => {
		const file = path.join(dir, "child.lobster");
		await fsp.writeFile(
			file,
			JSON.stringify({ steps: [{ id: "child", run: printEnv(["LOBSTER_ARG_PASSED"]) }] }),
		);
		return file;
	});
after(async () => fsp.rm(path.dirname(await childWorkflow), { recursive: true, force: true }));

const ticket = { id: 7, title: 'it\'s "broken"' };

for (const { name, value, text } of [
	{ name: "object", value: ticket, text: JSON.stringify(ticket) },
	{ name: "object with a toString field", value: { toString: "x" }, text: '{"toString":"x"}' },
	{ name: "empty object", value: {}, text: "{}" },
	{ name: "array of objects", value: [ticket, null], text: JSON.stringify([ticket, null]) },
	{ name: "nested array holding an object", value: [1, [{ id: 2 }]], text: '[1,[{"id":2}]]' },
	{ name: "array of strings", value: ["a", "b"], text: "a,b" },
	{ name: "nested scalar array", value: [1, [2, null]], text: "1,2," },
	{ name: "empty array", value: [], text: "" },
	{ name: "string", value: "[object Object]", text: "[object Object]" },
	{ name: "number", value: 1.5, text: "1.5" },
	{ name: "boolean", value: false, text: "false" },
	{ name: "null", value: null, text: "null" },
]) {
	test(`workflow arg rendering: ${name}`, async () => {
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lobster-workflow-arg-value-"));
		const filePath = path.join(tmpDir, "workflow.lobster");
		await fsp.writeFile(
			filePath,
			JSON.stringify({
				args: { value: { default: "unset" } },
				env: { RENAMED: "${value}" },
				steps: [
					{ id: "env", run: printEnv(["LOBSTER_ARG_VALUE", "RENAMED"]) },
					{
						id: "stdin",
						stdin: "${value}",
						run: echoStdin,
					},
					{ id: "child", workflow: await childWorkflow, workflow_args: { passed: value } },
					{
						id: "report",
						env: { ENV: "$env.stdout", STDIN: "$stdin.stdout", CHILD: "$child.stdout" },
						run: printEnv(["ENV", "STDIN", "CHILD"]),
					},
				],
			}),
		);

		const result = await runWorkflowFile({
			filePath,
			args: { value },
			ctx: toolContext(tmpDir),
		});

		const [env, stdin, child] = result.output as string[];
		assert.deepEqual(JSON.parse(env), [text, text]);
		assert.equal(stdin, text);
		assert.equal(child, text);
	});
}

test("step references inside an object arg stay literal", async () => {
	const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lobster-object-arg-ref-"));
	const filePath = path.join(tmpDir, "workflow.lobster");
	await fsp.writeFile(
		filePath,
		JSON.stringify({
			steps: [
				{ id: "draft", run: "echo drafted" },
				{ id: "stdin", stdin: "$draft.json${note}${ticket}$draft.stdout", run: echoStdin },
				{ id: "env", env: { TICKET: "${ticket}" }, run: printEnv(["TICKET"]) },
				{
					id: "report",
					env: { STDIN: "$stdin.stdout", TICKET: "$env.stdout" },
					run: printEnv(["STDIN", "TICKET"]),
				},
			],
		}),
	);
	const literal = { title: "$draft.stdout" };
	const result = await runWorkflowFile({
		filePath,
		args: { ticket: literal, note: "<$draft.stdout>" },
		ctx: toolContext(tmpDir),
	});
	const [stdin, env] = result.output as string[];
	assert.equal(stdin, `<drafted\n>${JSON.stringify(literal)}drafted\n`);
	assert.deepEqual(JSON.parse(env), [JSON.stringify(literal)]);
});

for (const origin of ["earlier release", "this release"]) {
	test(`a run paused by ${origin} keeps its object arg text on resume`, async () => {
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lobster-object-arg-resume-"));
		const filePath = path.join(tmpDir, "workflow.lobster");
		const workflow = {
			steps: [
				{ id: "ask", pipeline: "exec --json echo [1] | ask --prompt 'Use ${ticket}?'" },
				{ id: "gate", approval: "Continue?" },
				{ id: "child", workflow: await childWorkflow, workflow_args: { passed: { id: 7 } } },
				{
					id: "after",
					env: { RENAMED: "${ticket}", CHILD: "$child.stdout" },
					run: printEnv(["LOBSTER_ARG_TICKET", "RENAMED", "CHILD", "LOBSTER_ARGS_JSON"]),
				},
			],
		};
		await fsp.writeFile(filePath, JSON.stringify(workflow));
		const ctx = toolContext(tmpDir);
		const ticket = { id: 7 };
		const earlier = origin === "earlier release";
		const text = earlier ? "[object Object]" : JSON.stringify(ticket);

		const asked = await runWorkflowFile({
			filePath,
			args: { ticket: earlier ? text : ticket },
			ctx,
		});
		assert.equal(asked.requiresInput.prompt, `Use ${text}?`);
		if (earlier) {
			const stateDir = ctx.env.LOBSTER_STATE_DIR;
			const [name] = (await fsp.readdir(stateDir)).filter((entry) => entry.endsWith(".json"));
			const stateFile = path.join(stateDir, name);
			const { objectArgsAsJson: _marker, ...state } = JSON.parse(
				await fsp.readFile(stateFile, "utf8"),
			);
			await fsp.writeFile(stateFile, JSON.stringify({ ...state, args: { ticket } }));
		}

		const askToken = decodeResumeToken(asked.requiresInput.resumeToken) as any;
		const response = { decision: "approve" };
		const edited = JSON.stringify(workflow).replace("Use ", "Edited ");
		await fsp.writeFile(filePath, edited);
		await assert.rejects(
			runWorkflowFile({ resume: askToken, response, ctx }),
			/workflow pipeline changed since input request/,
		);
		await fsp.writeFile(filePath, JSON.stringify(workflow));

		const gated = await runWorkflowFile({ resume: askToken, response, ctx });
		assert.equal(gated.status, "needs_approval");
		const gateToken = decodeResumeToken(gated.requiresApproval.resumeToken) as any;
		const done = await runWorkflowFile({ resume: gateToken, approved: true, ctx });
		assert.deepEqual(done.output, [text, text, text, JSON.stringify({ ticket })]);
	});
}
