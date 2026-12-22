import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { parsePipeline } from "../src/parser.js";
import { parseResumeArgs } from "../src/resume.js";
import { validatePrTarget } from "../src/recipes/github/read_pr.js";
import { createDefaultRegistry } from "../src/commands/registry.js";

const invoke = "tool action url sessionKey session-key itemKey item-key args-json";
const llm = "provider model state-key schema-version max-output-tokens";
for (const [command, options] of Object.entries({
	"gog.gmail.search": "query max limit",
	"email.triage": "limit emit model state-key max-output-tokens",
	"openclaw.agent":
		"agent session-key sessionKey sessionId session-id session-key-template sessionKeyTemplate model",
	"openclaw.invoke": invoke,
	"clawd.invoke": invoke,
	"llm.invoke": llm,
	"llm_task.invoke": llm,
	"workflows.run": "name",
	"diff.last": "key",
	approve: "limit preview-limit previewLimit",
	template: "file",
})) {
	test(`${command} rejects missing selectors before running any stage`, () => {
		for (const option of options.split(" ")) {
			for (const value of ["", "=", ' ""', ' "  "', " --other", "= --" + option + " ok"]) {
				assert.throws(() => parsePipeline(`exec echo ok | ${command} --${option}${value}`), {
					message: `${command} --${option} requires a value`,
				});
			}
		}
	});
}

test("Gmail never ignores a requested account or an empty preview flag", () => {
	for (const name of ["gog.gmail.search", "gog.gmail.send"]) {
		for (const value of ["", "=", ' " "', " personal"]) {
			assert.throws(() => parsePipeline(name + " --account" + value), /does not support --account/);
		}
	}
	for (const name of ["gog.gmail.send", "openclaw.invoke", "clawd.invoke"]) {
		for (const flag of ["dryRun", "dry-run"]) {
			assert.equal(parsePipeline(`${name} --${flag}`)[0].args[flag], true);
			for (const value of ["=", ' ""', ' " "']) {
				assert.throws(() => parsePipeline(`${name} --${flag}${value}`), /requires a value/);
			}
		}
	}
});

test("blank resume targets cannot fall back to another selector", () => {
	for (const flag of ["--id", "--token"]) {
		for (const value of [[flag], [flag + "="], [flag, ""], [flag, "  "]]) {
			assert.throws(() => parseResumeArgs([...value, "--cancel"]), /requires a value/);
		}
	}
});

test("GitHub monitor selectors reject blank values", () => {
	for (const key of ["repo", "pr", "key"]) {
		for (const value of ["", "  "]) {
			assert.throws(
				() => validatePrTarget({ repo: "sample/demo", pr: 1, [key]: value }, "monitor"),
				/requires/,
			);
		}
	}
});

test("explicit blank fields do not project empty records", async () => {
	const command = createDefaultRegistry().get("pick");
	await assert.rejects(command.run({ args: { _: ["  "] }, input: [] }), /field list/);
});

test("invoke shims and quoted pipeline commands print help without configuration", () => {
	for (const name of ["openclaw.invoke", "clawd.invoke"]) {
		for (const argv of [
			[`bin/${name}.js`, "--help"],
			["bin/lobster.js", `${name} --help`],
		]) {
			const r = spawnSync(process.execPath, argv, { encoding: "utf8", env: {} });
			assert.equal(r.status, 0, r.stderr);
			assert.equal(r.stderr, "");
			assert.ok(r.stdout.startsWith(name));
			assert.match(r.stdout, /Usage:/);
		}
	}
});

test("quoted command help keeps the tool envelope and never dispatches", () => {
	const r = spawnSync(
		process.execPath,
		["bin/lobster.js", "run", "--mode", "tool", "openclaw.invoke --help"],
		{ encoding: "utf8", env: {} },
	);
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.stderr, "");
	const result = JSON.parse(r.stdout);
	assert.equal(result.status, "ok");
	assert.deepEqual(result.output, [createDefaultRegistry().get("openclaw.invoke").help()]);
});
