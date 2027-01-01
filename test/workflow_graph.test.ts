import test from "node:test";
import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { renderWorkflowGraph } from "../src/workflows/graph.js";

function runCli(args: string[], env?: Record<string, string | undefined>) {
	const bin = path.join(process.cwd(), "bin", "lobster.js");
	return spawnSync(process.execPath, [bin, ...args], {
		encoding: "utf8",
		env: { ...process.env, ...env },
	});
}

test("workflow graph renderer outputs mermaid nodes and labeled edges", () => {
	const workflow = {
		args: { city: { default: "Phoenix" } },
		steps: [
			{ id: "fetch", run: "weather --json ${city}" },
			{ id: "confirm", approval: "Proceed?", stdin: "$fetch.json" },
			{
				id: "advice",
				pipeline: 'llm.invoke --prompt "Summarize this weather"',
				stdin: "$fetch.stdout",
				when: "$confirm.approved && $fetch.json.temp > 70",
			},
		],
	};

	const output = renderWorkflowGraph({ workflow, format: "mermaid", args: { city: "Seattle" } });
	assert.match(output, /^flowchart TD/m);
	assert.match(output, /fetch\["fetch\\nrun: weather --json Seattle"\]/);
	assert.match(output, /confirm\{"confirm\\napproval gate"\}/);
	assert.match(
		output,
		/advice\["advice\\npipeline: llm\.invoke --prompt &quot;Summarize this weather&quot;"\]/,
	);
	assert.match(output, /fetch -->\|stdin\| confirm/);
	assert.match(output, /fetch -->\|stdin\| advice/);
	assert.match(
		output,
		/confirm -->\|when: \$confirm\.approved &amp;&amp; \$fetch\.json\.temp &gt; 70\| advice/,
	);
});

test("workflow graph renderer contains Mermaid metacharacters in labels", () => {
	const output = renderWorkflowGraph({
		workflow: {
			steps: [{ id: "unsafe", run: 'echo \\"quoted" | next <tag>' }],
		},
		format: "mermaid",
	});

	assert.match(output, /echo \\&quot;quoted&quot; &#124; next &lt;tag&gt;/);
	assert.doesNotMatch(output, /"quoted"/);
});

test("workflow graph renderer outputs dot with approval shape", () => {
	const workflow = {
		steps: [
			{ id: "fetch", run: "echo hello" },
			{ id: "confirm", approval: "Proceed?", stdin: "$fetch.stdout" },
		],
	};

	const output = renderWorkflowGraph({ workflow, format: "dot" });
	assert.match(output, /^digraph workflow \{/m);
	assert.match(output, /"confirm" \[shape=diamond,label="confirm\\\\napproval gate"\];/);
	assert.match(output, /"fetch" -> "confirm" \[label="stdin"\];/);
});

test("cli graph defaults to mermaid and resolves --args-json values", async () => {
	const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lobster-graph-cli-"));
	const filePath = path.join(tmpDir, "workflow.lobster");
	const workflow = [
		"name: weather-check",
		"args:",
		"  city:",
		"    default: Phoenix",
		"steps:",
		"  - id: fetch",
		"    run: weather --json ${city}",
		"  - id: confirm",
		"    approval: Proceed?",
		"    stdin: $fetch.json",
	].join("\n");
	await fsp.writeFile(filePath, workflow, "utf8");

	const result = runCli(["graph", "--file", filePath, "--args-json", '{"city":"Seattle"}']);
	assert.equal(result.status, 0, `stderr=${result.stderr}`);
	assert.match(result.stdout, /^flowchart TD/m);
	assert.match(result.stdout, /run: weather --json Seattle/);
	assert.match(result.stdout, /confirm\{"confirm\\napproval gate"\}/);
});

test("cli graph supports --format dot", async () => {
	const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lobster-graph-dot-"));
	const filePath = path.join(tmpDir, "workflow.lobster");
	const workflow = [
		"steps:",
		"  - id: fetch",
		"    run: echo hello",
		"  - id: gate",
		"    approval: Proceed?",
		"    stdin: $fetch.stdout",
	].join("\n");
	await fsp.writeFile(filePath, workflow, "utf8");

	const result = runCli(["graph", "--file", filePath, "--format", "dot"]);
	assert.equal(result.status, 0, `stderr=${result.stderr}`);
	assert.match(result.stdout, /^digraph workflow \{/m);
	assert.match(result.stdout, /"gate" \[shape=diamond/);
});

test("cli graph rejects a --file flag without a workflow path", async (t) => {
	const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lobster-graph-file-flag-"));
	t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
	const filePath = path.join(tmpDir, "workflow.lobster");
	await fsp.writeFile(filePath, "steps:\n  - id: s\n    run: echo ok\n", "utf8");

	for (const fileArgs of [
		["--file"],
		["--file="],
		["--file", "   "],
		["--file=  "],
		["--file", "   ", "--file", filePath],
		["--file", filePath, "--file"],
		["--file=", filePath],
		["--file", "--format", "dot", filePath],
	]) {
		const result = runCli(["graph", ...fileArgs]);
		assert.equal(result.status, 2, `args=${JSON.stringify(fileArgs)} stdout=${result.stdout}`);
		assert.equal(result.stderr, "graph requires a workflow file path (use --file <path>)\n");
		assert.equal(result.stdout, "");
	}
});

test("cli graph rejects unsupported formats and empty --format values", async (t) => {
	const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lobster-graph-bad-format-"));
	t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
	const filePath = path.join(tmpDir, "workflow.lobster");
	await fsp.writeFile(filePath, "steps:\n  - id: s\n    run: echo ok\n", "utf8");

	for (const formatArgs of [
		["--format", "svg"],
		["--format"],
		["--format", ""],
		["--format="],
		["--format", "dot", "--format"],
	]) {
		const result = runCli(["graph", "--file", filePath, ...formatArgs]);
		assert.equal(result.status, 2, `args=${JSON.stringify(formatArgs)} stdout=${result.stdout}`);
		assert.match(result.stderr, /graph --format must be one of: mermaid, dot, ascii/);
		assert.equal(result.stdout, "");
	}
});

test("graph help takes precedence over missing option values", () => {
	for (const option of ["--file", "--args-json", "--format"]) {
		const result = runCli(["graph", option, "--help"]);
		assert.equal(result.status, 0);
		assert.equal(result.stderr, "");
		assert.match(result.stdout, /--format\s+Output format/);
	}
});

test("cli graph truncates labels without splitting Unicode surrogate pairs", async (t) => {
	const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lobster-graph-unicode-"));
	t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
	const filePath = path.join(tmpDir, "workflow.lobster");
	const workflow = [
		"steps:",
		"  - id: source",
		'    run: "true"',
		"  - id: split",
		`    run: ${JSON.stringify(`${"x".repeat(73)}😀tail`)}`,
		`    when: ${JSON.stringify(`$source.x ${"x".repeat(52)}😀tail`)}`,
		"  - id: complete",
		`    run: ${JSON.stringify(`${"x".repeat(72)}😀tail`)}`,
		"  - id: ascii",
		`    run: ${JSON.stringify(`${"x".repeat(75)}tail`)}`,
	].join("\n");

	await fsp.writeFile(filePath, workflow, "utf8");

	const result = runCli(["graph", "--file", filePath]);
	assert.equal(result.status, 0, `stderr=${result.stderr}`);
	assert.ok(result.stdout.includes('source["source\\nrun: true"]'));
	assert.ok(result.stdout.includes(`run: ${"x".repeat(73)}…`));
	assert.ok(result.stdout.includes(`when: $source.x ${"x".repeat(52)}…`));
	assert.ok(result.stdout.includes(`run: ${"x".repeat(72)}😀…`));
	assert.ok(result.stdout.includes(`run: ${"x".repeat(74)}…`));
	assert.doesNotMatch(result.stdout, /\uFFFD/);
});
