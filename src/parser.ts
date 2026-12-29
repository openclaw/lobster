import { isDeepStrictEqual } from "node:util";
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
type ExecArgs = { _: string[]; shell?: string | true };

/**
 * Reads an exec stage the way built-in exec runs it, with everything that belongs to the command in
 * execArgs._. args stays what it always was: replacement exec handlers and saved runs read it.
 */
function parseExecStage(tokens: string[]): { args: ExecArgs; execArgs?: ExecArgs } {
	const own: string[] = [];
	const command: string[] = [];
	let direct = false;
	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i];
		if (tok === "--") {
			direct = command.length === 0;
			// Before the command it only ends exec's options; after it, the command gets it too.
			command.push(...tokens.slice(direct ? i + 1 : i));
			break;
		}
		const name = /^--([^=]*)/.exec(tok)?.[1];
		if (name === undefined || (command.length > 0 && !execOptions.includes(name))) {
			command.push(tok);
			continue;
		}
		own.push(tok);
		const next = tokens[i + 1];
		if (!tok.includes("=") && name !== "json" && next !== undefined && !next.startsWith("--")) {
			own.push(next);
			i++;
		}
	}
	const positional = parseArgs(tokens, "exec", true);
	let args = positional;
	try {
		args = parseArgs(tokens, "exec");
	} catch {
		// A word after --_ has always crashed that parser, so no saved run or handler expects a result.
	}
	const { shell, ...options } = parseArgs(own, "exec") as ExecArgs;
	if (!direct && (shell || isShellLine(positional._))) {
		// Words after a shell line are ignored, so a -- among them only ends exec's options.
		if (!command.includes("--") && Array.isArray(args._)) return { args };
		const line = typeof shell === "string" && shell ? shell : command[0];
		return { args, execArgs: { ...options, shell: line, _: [] } };
	}
	const execArgs: ExecArgs = { ...options, _: command };
	// An empty --shell has never stopped exec from running the command that follows it.
	if (direct && shell !== undefined) execArgs.shell = shell;
	return isDeepStrictEqual(args, execArgs) ? { args } : { args, execArgs };
}

function parseArgs(tokens: string[], command: string, keepPositionals = false) {
	const args = { _: [] as string[] };
	const scoped = scopedOptions.get(command);
	function assign(key: string, value: string | true) {
		// Saved runs and replacement exec handlers still see --_ replace the positional arguments.
		if (keepPositionals && key === "_") return;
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

/** legacyExec reads exec stages as releases that dropped the command's options did. */
export function parsePipeline(input, { legacyExec = false } = {}) {
	const stages = splitPipes(input);
	if (stages.length === 0) throw new Error("Empty pipeline");

	return stages.map((stage) => {
		const tokens = tokenizeCommand(stage);
		if (tokens.length === 0) throw new Error("Empty command stage");
		const name = tokens[0];
		const rest = tokens.slice(1);
		const parsed: { args: ExecArgs; execArgs?: ExecArgs } =
			name === "exec" && !legacyExec ? parseExecStage(rest) : { args: parseArgs(rest, name) };
		return { name, ...parsed, raw: stage };
	});
}
