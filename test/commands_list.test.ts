import test from "node:test";
import assert from "node:assert/strict";
import { createDefaultRegistry } from "../src/commands/registry.js";
import { sharedAjv } from "../src/validation.js";

function streamOf(items) {
	return (async function* () {
		for (const item of items) yield item;
	})();
}

test("commands.list returns command inventory including stdlib + workflows", async () => {
	const registry = createDefaultRegistry();
	const cmd = registry.get("commands.list");
	assert.ok(cmd, "commands.list should be registered");

	const res = await cmd.run({
		input: streamOf([]),
		args: { _: [] },
		ctx: {
			stdin: process.stdin,
			stdout: process.stdout,
			stderr: process.stderr,
			env: process.env,
			registry,
			mode: "tool",
			render: { json() {}, lines() {} },
		},
	});

	const items = [];
	for await (const it of res.output) items.push(it);

	const names = items.map((x) => x.name).sort();

	// A couple representative commands we always expect.
	assert.ok(names.includes("exec"));
	assert.ok(names.includes("json"));
	assert.ok(names.includes("llm.invoke"));
	assert.ok(names.includes("workflows.list"));
	assert.ok(names.includes("commands.list"));

	const self = items.find((x) => x.name === "commands.list");
	assert.ok(self);
	assert.equal(typeof self.description, "string");
	assert.ok(self.description.length > 0);
	// Schema should be present for commands that declare it.
	assert.ok(self.argsSchema);
});

test("commands.list schemas include every flag a command's own usage line documents", () => {
	const registry = createDefaultRegistry();
	const missing = [];
	for (const name of registry.list()) {
		const cmd = registry.get(name);
		const properties = Object.keys(cmd.meta?.argsSchema?.properties ?? {});
		const usage = String(cmd.help?.() ?? "")
			.split(/\n\n/)
			.find((block) => block.startsWith("Usage:"));
		for (const line of usage?.split("\n").slice(1) ?? []) {
			for (const stage of line.split("|").map((part) => part.trim())) {
				if (stage.split(/\s+/)[0] !== name) continue;
				for (const [, flag] of stage.matchAll(/--([a-z][\w-]*)/g)) {
					if (!properties.includes(flag)) missing.push(`${name} --${flag}`);
				}
			}
		}
	}
	assert.deepEqual(missing, []);
});

test("exec schema does not require a positional command when --shell is used", async () => {
	const exec = createDefaultRegistry().get("exec");
	assert.ok(!exec.meta.argsSchema.required.includes("_"));
	const validate = sharedAjv.compile(exec.meta.argsSchema);
	assert.ok(validate({ shell: "echo hi" }));
	assert.ok(validate({ _: ["echo", "hi"] }));
	assert.ok(!validate({}));
	assert.ok(!validate({ json: true }));
	assert.ok(!validate({ _: [] }));
	assert.ok(!validate({ shell: "", _: [] }));
	const result = await exec.run({
		input: streamOf([]),
		args: { shell: "echo schema" },
		ctx: { env: process.env },
	});
	const output = [];
	for await (const item of result.output) output.push(item);
	assert.deepEqual(output, ["schema"]);
});
