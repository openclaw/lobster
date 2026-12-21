import { tokenizeCommand } from "../../command_tokens.js";
import { drain, streamOf } from "../../streams.js";
import { runAbortableProcess } from "../../abortable_process.js";

function parseCommand(command: string) {
	const [executable, ...argv] = tokenizeCommand(command, "sdk");
	return { command: executable, argv };
}

export function exec(
	cmdString: string,
	options: { json?: boolean; shell?: boolean; cwd?: string } = {},
) {
	const parseJson = options.json !== false;
	const useShell = options.shell === true;
	const cwd = options.cwd ?? process.cwd();

	return {
		type: "exec",
		command: cmdString,

		async run({ input, ctx }) {
			await drain(input);
			const env = ctx.env ?? process.env;
			const invocation = useShell ? { shellCommand: cmdString } : parseCommand(cmdString);
			const command = "command" in invocation ? invocation.command : cmdString;
			const { stdout, stderr, code } = await runAbortableProcess({
				...invocation,
				env,
				cwd,
				signal: ctx.signal,
				forceTerminationSignal: ctx.forceTerminationSignal,
				notFoundMessage: useShell
					? "exec shell not found; check LOBSTER_SHELL or ComSpec"
					: `Failed to execute ${command}: spawn ${command} ENOENT`,
			});
			if (code !== 0) {
				throw new Error(`${command} exited with code ${code}: ${stderr.trim() || stdout.trim()}`);
			}

			let output;
			if (parseJson) {
				try {
					output = JSON.parse(stdout.trim() || "[]");
				} catch {
					throw new Error(`exec output is not valid JSON: ${stdout.slice(0, 100)}`);
				}
			} else {
				output = stdout;
			}

			return { output: streamOf(Array.isArray(output) ? output : [output]) };
		},
	};
}
