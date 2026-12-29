import { requireOptionValue } from "./commands/stdlib/option_value.js";
import { tokenizeCommand } from "./command_tokens.js";
import { isShellLine } from "./shell.js";

function splitPipes(input) {
	const parts = [];
	let current = "";
	let quote = null;

	for (let i = 0; i < input.length; i++) {
		const ch = input[i];

		if (quote) {
			if (ch === "\\") {
				const next = input[i + 1];
				if (next) {
					current += ch + next;
					i++;
					continue;
				}
			}
			current += ch;
			if (ch === quote) {
				quote = null;
			}
			continue;
		}

		if (ch === '"' || ch === "'") {
			quote = ch;
			current += ch;
			continue;
		}

		if (ch === "|") {
			parts.push(current.trim());
			current = "";
			continue;
		}

		current += ch;
	}

	if (quote) throw new Error("Unclosed quote");
	if (current.trim().length > 0) parts.push(current.trim());
	return parts;
}

const invokeOptions = [
	"url",
	"tool",
	"action",
	"session-key",
	"sessionKey",
	"item-key",
	"itemKey",
	"args-json",
];
const llmOptions = ["provider", "model", "state-key", "schema-version", "max-output-tokens"];
const scopedOptions = new Map<string, readonly string[]>([
	["template", ["file"]],
	["diff.last", ["key"]],
	["head", ["n"]],
	["sort", ["key"]],
	["dedupe", ["key"]],
	["groupBy", ["key"]],
	["map", ["wrap", "unwrap"]],
	["approve", ["limit", "preview-limit", "previewLimit"]],
	["workflows.run", ["name"]],
	["gog.gmail.search", ["query", "max", "limit"]],
	["email.triage", ["limit", "model", "state-key", "emit", "max-output-tokens"]],
	["openclaw.invoke", invokeOptions],
	["clawd.invoke", invokeOptions],
	[
		"openclaw.agent",
		[
			"agent",
			"model",
			"sessionKey",
			"session-key",
			"sessionId",
			"session-id",
			"sessionKeyTemplate",
			"session-key-template",
		],
	],
	["llm.invoke", llmOptions],
	["llm_task.invoke", llmOptions],
]);

const execOptions = ["json", "shell", "stdin"];

function parseArgs(tokens: string[], command: string, passExecOptions: boolean) {
	const args = { _: [] as string[] };
	const scoped = scopedOptions.get(command);
	function assign(key: string, value: string | true) {
		// Validate every occurrence before a later flag can overwrite it.
		if (scoped?.includes(key)) requireOptionValue(command, key, value);
		if (key === "account" && (command === "gog.gmail.search" || command === "gog.gmail.send")) {
			throw new Error(`${command} does not support --account; configure the account in gog`);
		}
		if (
			(command === "gog.gmail.send" ||
				command === "openclaw.invoke" ||
				command === "clawd.invoke") &&
			(key === "dry-run" || key === "dryRun") &&
			value !== true
		) {
			requireOptionValue(command, key, value);
		}
		args[key] = value;
	}

	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i];

		if (tok.startsWith("--")) {
			const eq = tok.indexOf("=");
			const name = tok.slice(2, eq === -1 ? undefined : eq);
			// After the executable, an option exec does not define belongs to that command.
			if (passExecOptions && args._.length > 0 && !execOptions.includes(name)) {
				args._.push(tok);
				continue;
			}
			if (eq !== -1) {
				assign(name, tok.slice(eq + 1));
				continue;
			}

			const next = tokens[i + 1];
			if ((command === "exec" && name === "json") || next === undefined || next.startsWith("--")) {
				assign(name, true);
				continue;
			}
			assign(name, next);
			i++;
			continue;
		}

		args._.push(tok);
	}

	return args;
}

export function parsePipeline(input) {
	return parseStages(input, true);
}

/** Parses as releases up to 2026.12.1 did, to finish the workflow runs they paused. */
export function parsePipelineWithoutExecOptions(input: string) {
	return parseStages(input, false);
}

function parseStages(input: string, passExecOptions: boolean) {
	const stages = splitPipes(input);
	if (stages.length === 0) throw new Error("Empty pipeline");

	return stages.map((stage) => {
		const tokens = tokenizeCommand(stage);
		if (tokens.length === 0) throw new Error("Empty command stage");
		const name = tokens[0];
		let args = parseArgs(tokens.slice(1), name, false);
		// Only the whole stage shows whether a first argument with spaces is a shell line.
		if (passExecOptions && name === "exec" && !isShellLine(args._)) {
			args = parseArgs(tokens.slice(1), name, true);
		}
		return { name, args, raw: stage };
	});
}
