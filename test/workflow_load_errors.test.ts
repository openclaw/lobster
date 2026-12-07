import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { loadWorkflowFile } from "../src/workflows/file.js";

const brokenFiles = {
	"YAML syntax":
		"name: child\nsteps:\n  - id: a\n    run: echo hi\n   - id: b\n    run: echo bye\n",
	"empty steps": "name: child\nsteps: []\n",
};

const invocations = {
	"human run of the parent": ["run", "--file", "parent.lobster"],
	"tool run of the parent": ["run", "--mode", "tool", "--file", "parent.lobster"],
	"graph of the child": ["graph", "--file", "child.lobster"],
};

for (const [problem, childText] of Object.entries(brokenFiles)) {
	for (const [label, args] of Object.entries(invocations)) {
		test(`${label} names child.lobster when it has ${problem}`, async () => {
			const dir = await mkdtemp(join(tmpdir(), "lobster-load-error-"));
			try {
				await writeFile(
					join(dir, "parent.lobster"),
					"name: parent\nsteps:\n  - id: child\n    workflow: ./child.lobster\n",
				);
				await writeFile(join(dir, "child.lobster"), childText);
				const result = spawnSync(process.execPath, [resolve("bin/lobster.js"), ...args], {
					cwd: dir,
					encoding: "utf8",
				});
				assert.notEqual(result.status, 0);
				const message = args.includes("tool")
					? JSON.parse(result.stdout).error.message
					: result.stderr;
				assert.match(message, /child\.lobster: /);
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		});
	}
}

test("the named load error keeps the original error as its cause", async () => {
	const dir = await mkdtemp(join(tmpdir(), "lobster-load-error-"));
	try {
		const filePath = join(dir, "broken.json");
		await writeFile(filePath, "{ steps: [] ");
		await assert.rejects(loadWorkflowFile(filePath), (err: Error) => {
			assert.ok(err.message.startsWith(`${filePath}: `));
			assert.ok(err.cause instanceof SyntaxError);
			return true;
		});
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
