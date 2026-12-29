import { drain, streamOf } from "../../streams.js";
import { runAbortableProcess } from "../../abortable_process.js";
import { isShellLine } from "../../shell.js";

function resolveArgs({ args, execArgs = undefined }) {
	const { "": direct, ...resolved } = execArgs ?? {};
	if (direct === true && resolved.shell !== undefined && resolved._.length) {
		throw new Error("exec cannot combine --shell with a command after --");
	}
	return execArgs ? resolved : args;
}

export const execCommand = {
	name: "exec",
	meta: {
		description: "Run an OS command",
		argsSchema: {
			type: "object",
			properties: {
				json: { type: "boolean", description: "Parse stdout as JSON (single value)." },
				shell: { type: "string", description: "Run via the system shell with this command line." },
				stdin: {
					type: "string",
					enum: ["raw", "json", "jsonl"],
					description: "Write pipeline input to the command's stdin in this format.",
				},
				_: { type: "array", items: { type: "string" }, description: "Command + args." },
			},
			required: [],
			anyOf: [
				{ required: ["shell"], properties: { shell: { minLength: 1 } } },
				{ required: ["_"], properties: { _: { minItems: 1 } } },
			],
		},
		sideEffects: ["local_exec"],
	},
	help() {
		return (
			`exec — run an OS command\n\n` +
			`Usage:\n` +
			`  exec <command...>\n` +
			`  exec --stdin raw|json|jsonl <command...>\n` +
			`  exec --json <command...>\n` +
			`  exec --shell "<command line>"\n` +
			`  exec -- <command...>\n\n` +
			`Notes:\n` +
			`  - Other options after the command are passed to it unchanged.\n` +
			`  - --json, --stdin and --shell belong to exec, before or after the command.\n` +
			`  - After --, they belong to the command too. A -- after the command is passed to it.\n` +
			`  - exec -- <command...> never uses the system shell and cannot be combined with --shell.\n` +
			`  - With --json, parses stdout as JSON (single value).\n` +
			`  - With --stdin, writes pipeline input to stdin.\n` +
			`  - With --shell (or a single arg containing spaces), runs via the system shell.\n` +
			`    Put the command's options inside that line; other options after it are ignored.\n`
		);
	},
	resolveArgs,
	async run({ input, args: stageArgs, execArgs = undefined, ctx }) {
		const args = resolveArgs({ args: stageArgs, execArgs });
		const cmd = args._ ?? [];
		const cwd = ctx?.cwd ?? process.cwd();

		const shellLine = typeof args.shell === "string" ? args.shell : null;
		const useShell = Boolean(args.shell) || (execArgs?.[""] !== true && isShellLine(cmd));
		const stdinMode = typeof args.stdin === "string" ? String(args.stdin).toLowerCase() : null;

		if (!cmd.length && !shellLine) throw new Error("exec requires a command");

		let stdinPayload = null;
		if (stdinMode) {
			const items = [];
			for await (const item of input) items.push(item);
			stdinPayload = encodeStdin(items, stdinMode);
		} else {
			await drain(input);
		}

		const options = {
			env: ctx.env,
			cwd,
			stdin: stdinPayload,
			signal: ctx.signal,
			assertInvocationCurrent: ctx.assertInvocationCurrent,
			forceTerminationSignal: ctx.forceTerminationSignal,
		};
		const command = useShell ? (shellLine ?? cmd[0] ?? "") : cmd[0];
		const { stdout, stderr, code } = useShell
			? await runAbortableProcess({
					...options,
					shellCommand: command,
					notFoundMessage: "exec shell not found; check LOBSTER_SHELL or ComSpec",
				})
			: await runAbortableProcess({
					...options,
					command: cmd[0],
					argv: cmd.slice(1),
					notFoundMessage: `exec command not found: ${cmd[0]}`,
				});
		if (code !== 0)
			throw new Error(`exec failed (${code}): ${stderr.trim() || stdout.trim() || command}`);

		if (args.json) {
			let parsed;
			try {
				parsed = JSON.parse(stdout.trim() || "null");
			} catch (err) {
				throw new Error(
					`exec --json could not parse stdout as JSON: ${err?.message ?? String(err)}`,
				);
			}

			return {
				output: streamOf(Array.isArray(parsed) ? parsed : [parsed]),
			};
		}

		const lines = stdout.split(/\r?\n/).filter(Boolean);
		return { output: streamOf(lines) };
	},
};

function encodeStdin(items, mode) {
	if (mode === "json") return JSON.stringify(items);
	if (mode === "jsonl") {
		return items.map((item) => JSON.stringify(item)).join("\n") + (items.length ? "\n" : "");
	}
	if (mode === "raw") {
		return items.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join("\n");
	}
	throw new Error(`exec --stdin must be raw, json, or jsonl (got ${mode})`);
}
