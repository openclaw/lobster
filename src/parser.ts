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

/**
 * Adds the command line exec should run when args alone would lose part of it. args keeps its
 * shape, because replacement exec handlers and saved runs read it too.
 */
function parseExecStage(tokens: string[]): { args: { _: string[] }; argv?: string[] } {
	const argv: string[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i];
		const name = /^--([^=]*)/.exec(tok)?.[1];
		if (name === undefined || (argv.length > 0 && !execOptions.includes(name))) {
			argv.push(tok);
			continue;
		}
		if (tok === "--") {
			const direct = tokens.slice(i + 1);
			return { args: { ...parseArgs(tokens.slice(0, i), "exec"), _: direct }, argv: direct };
		}
		const next = tokens[i + 1];
		if (!tok.includes("=") && name !== "json" && next !== undefined && !next.startsWith("--")) i++;
	}
	const args = parseArgs(tokens, "exec");
	return isShellLine(args._) || argv.length === args._.length ? { args } : { args, argv };
}

function parseArgs(tokens: string[], command: string) {
	const args = { _: [] as string[] };
	const scoped = scopedOptions.get(command);
	function assign(key: string, value: string | true) {
		// A child option named --_ must not replace exec's positional arguments.
		if (command === "exec" && key === "_") return;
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
			if (eq !== -1) {
				const key = tok.slice(2, eq);
				const value = tok.slice(eq + 1);
				assign(key, value);
				continue;
			}

			const key = tok.slice(2);
			const next = tokens[i + 1];
			if ((command === "exec" && key === "json") || next === undefined || next.startsWith("--")) {
				assign(key, true);
				continue;
			}
			assign(key, next);
			i++;
			continue;
		}

		args._.push(tok);
	}

	return args;
}

export function parsePipeline(input) {
	const stages = splitPipes(input);
	if (stages.length === 0) throw new Error("Empty pipeline");

	return stages.map((stage) => {
		const tokens = tokenizeCommand(stage);
		if (tokens.length === 0) throw new Error("Empty command stage");
		const name = tokens[0];
		const rest = tokens.slice(1);
		const parsed = name === "exec" ? parseExecStage(rest) : { args: parseArgs(rest, name) };
		return { name, ...parsed, raw: stage };
	});
}
