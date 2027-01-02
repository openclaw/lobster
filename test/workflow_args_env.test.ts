import test, { after } from "node:test";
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

const childWorkflow = fsp
	.mkdtemp(path.join(os.tmpdir(), "lobster-child-arg-"))
	.then(async (dir) => {
		const childPath = path.join(dir, "child.lobster");
		await fsp.writeFile(
			childPath,
			JSON.stringify({
				steps: [
					{ id: "x", run: "echo unexpected" },
					{
						id: "child",
						run: 'node -e "process.stdout.write(JSON.stringify(process.env.LOBSTER_ARG_PASSED))"',
					},
				],
			}),
		);
		return childPath;
	});
after(async () => fsp.rm(path.dirname(await childWorkflow), { recursive: true, force: true }));

const ticket = { id: 7, title: 'it\'s "broken"' };

for (const { name, value, text } of [
	{ name: "object", value: ticket, text: JSON.stringify(ticket) },
	{ name: "object with a toString field", value: { toString: "x" }, text: '{"toString":"x"}' },
	{ name: "object with step reference text", value: { a: "$x.stdout" }, text: '{"a":"$x.stdout"}' },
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
	test(`LOBSTER_ARG_* rendering: ${name}`, async () => {
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lobster-workflow-arg-value-"));
		const filePath = path.join(tmpDir, "workflow.lobster");
		await fsp.writeFile(
			filePath,
			JSON.stringify({
				steps: [
					{ id: "x", run: "echo unexpected" },
					{ id: "child", workflow: await childWorkflow, workflow_args: { passed: value } },
					{
						id: "both",
						env: { CHILD: "$child.stdout" },
						run: 'node -e "process.stdout.write(JSON.stringify([process.env.LOBSTER_ARG_VALUE, process.env.CHILD]))"',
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

		assert.deepEqual(result.output, [text, text]);
	});
}

test("LOBSTER_ARG_* keeps the text of tagged YAML scalars", async () => {
	const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lobster-workflow-arg-yaml-"));
	const filePath = path.join(tmpDir, "workflow.lobster");
	await fsp.writeFile(
		filePath,
		[
			"args:",
			"  blob: { default: !!binary aGVsbG8= }",
			"  blobs: { default: [!!binary aGVsbG8=, b] }",
			"  day: { default: !!timestamp 2026-12-31 }",
			"steps:",
			"  - id: show",
			"    run: >-",
			`      node -e "const e = process.env; process.stdout.write([e.LOBSTER_ARG_BLOB, e.LOBSTER_ARG_BLOBS, e.LOBSTER_ARG_DAY].join('|'))"`,
			"",
		].join("\n"),
	);
	const result = await runWorkflowFile({
		filePath,
		ctx: {
			stdin: process.stdin,
			stdout: process.stdout,
			stderr: process.stderr,
			env: { ...process.env, LOBSTER_STATE_DIR: path.join(tmpDir, "state") },
			mode: "tool",
		},
	});
	assert.deepEqual(result.output, [`hello|hello,b|${new Date("2026-12-31")}`]);
});
