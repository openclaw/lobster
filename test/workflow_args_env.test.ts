import test from "node:test";
import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import path from "node:path";
import os from "node:os";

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
		const print = (names: string[]) =>
			`node -e "process.stdout.write(JSON.stringify([${names.map((key) => `process.env.${key}`).join(",")}]))"`;
		const childPath = path.join(tmpDir, "child.lobster");
		const filePath = path.join(tmpDir, "workflow.lobster");
		await fsp.writeFile(
			childPath,
			JSON.stringify({ steps: [{ id: "child", run: print(["LOBSTER_ARG_PASSED"]) }] }),
		);
		await fsp.writeFile(
			filePath,
			JSON.stringify({
				args: { value: { default: "unset" } },
				env: { RENAMED: "${value}" },
				steps: [
					{ id: "env", run: print(["LOBSTER_ARG_VALUE", "RENAMED"]) },
					{
						id: "stdin",
						stdin: "${value}",
						run: `node -e "process.stdin.pipe(process.stdout)"`,
					},
					{ id: "child", workflow: childPath, workflow_args: { passed: value } },
					{
						id: "report",
						env: { ENV: "$env.stdout", STDIN: "$stdin.stdout", CHILD: "$child.stdout" },
						run: print(["ENV", "STDIN", "CHILD"]),
					},
				],
			}),
		);

		const result = await runWorkflowFile({
			filePath,
			args: { value },
			ctx: {
				stdin: process.stdin,
				stdout: process.stdout,
				stderr: process.stderr,
				env: { ...process.env, LOBSTER_STATE_DIR: path.join(tmpDir, "state") },
				mode: "tool",
			},
		});

		const [env, stdin, child] = result.output as string[];
		assert.deepEqual(JSON.parse(env), [text, text]);
		assert.equal(stdin, text);
		assert.equal(child, text);
	});
}
