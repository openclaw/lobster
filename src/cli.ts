import { parsePipeline } from "./parser.js";
import { createDefaultRegistry } from "./commands/registry.js";
import { runPipeline } from "./runtime.js";
import { parseResumeArgs } from "./resume.js";
import { resumeToolRequest } from "./core/tool_runtime.js";
import { loadWorkflowFile, resolveWorkflowArgs, runWorkflowFile } from "./workflows/file.js";
import { renderWorkflowGraph } from "./workflows/graph.js";
import { parseWorkflowArgsJson } from "./workflows/values.js";
import type { WorkflowGraphFormat } from "./workflows/graph.js";
import { finalizePipelineToolRun } from "./pipeline_resume_state.js";
import { forceTerminateAbortableProcesses } from "./abortable_process.js";

const USAGE_TOPICS = new Set(["run", "resume", "doctor", "version", "help"]);

export async function runCli(argv) {
	const cancellation = createCliCancellation();
	try {
		await runCliWithSignal(argv, cancellation.signal, cancellation.signal);
	} finally {
		if (cancellation.exitCode !== undefined) {
			process.exitCode = cancellation.exitCode;
		}
		cancellation.dispose();
	}
}

async function runCliWithSignal(
	argv,
	signal: AbortSignal,
	forceTerminationSignal: AbortSignal = signal,
) {
	const registry = createDefaultRegistry();

	if (argv[0] === "graph") {
		await handleGraph({ argv: argv.slice(1) });
		return;
	}

	if (argv.length === 0 || argv.includes("-h") || argv.includes("--help")) {
		process.stdout.write(helpText(registry.list()));
		return;
	}

	if (argv[0] === "help") {
		const topic = argv[1];
		if (!topic) {
			process.stdout.write(helpText(registry.list()));
			return;
		}
		if (topic === "graph") {
			process.stdout.write(graphHelpText());
			return;
		}
		// These built-ins are documented in the top-level usage, which `<topic> --help` prints too.
		if (USAGE_TOPICS.has(topic)) {
			process.stdout.write(helpText(registry.list()));
			return;
		}
		const cmd = registry.get(topic);
		if (!cmd) {
			process.stderr.write(`Unknown command: ${topic}\n`);
			process.exitCode = 2;
			return;
		}
		process.stdout.write(cmd.help());
		return;
	}

	if (argv[0] === "version" || argv[0] === "--version" || argv[0] === "-v") {
		process.stdout.write(`${await readVersion()}\n`);
		return;
	}

	if (argv[0] === "doctor") {
		await handleDoctor({ argv: argv.slice(1), registry, signal, forceTerminationSignal });
		return;
	}

	if (argv[0] === "run") {
		await handleRun({ argv: argv.slice(1), registry, signal, forceTerminationSignal });
		return;
	}

	if (argv[0] === "resume") {
		await handleResume({ argv: argv.slice(1), registry, signal, forceTerminationSignal });
		return;
	}

	// Default: treat argv as a pipeline string.
	await handleRun({ argv, registry, signal, forceTerminationSignal });
}

function createCliCancellation() {
	const controller = new AbortController();
	let received: NodeJS.Signals | undefined;
	const terminatingSignals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"];
	const abort = (receivedSignal: NodeJS.Signals) => {
		if (received) {
			forceTerminateAbortableProcesses(controller.signal);
			return;
		}
		received = receivedSignal;
		controller.abort(new Error(`Received ${receivedSignal}`));
	};
	const listeners = new Map<NodeJS.Signals, () => void>();
	for (const terminatingSignal of terminatingSignals) {
		const listener = () => abort(terminatingSignal);
		listeners.set(terminatingSignal, listener);
		process.on(terminatingSignal, listener);
	}

	return {
		signal: controller.signal,
		get exitCode() {
			if (!received) return undefined;
			return (
				{
					SIGINT: 130,
					SIGHUP: 129,
					SIGQUIT: 131,
					SIGTERM: 143,
				} as const
			)[received];
		},
		dispose() {
			for (const [terminatingSignal, listener] of listeners) {
				process.removeListener(terminatingSignal, listener);
			}
		},
	};
}

async function handleGraph({ argv }) {
	const parsed = parseGraphArgs(argv);
	if (parsed.help) {
		process.stdout.write(graphHelpText());
		return;
	}

	if (!parsed.filePath) {
		process.stderr.write("graph requires a workflow file path (use --file <path>)\n");
		process.exitCode = 2;
		return;
	}

	if (!isWorkflowGraphFormat(parsed.format)) {
		process.stderr.write("graph --format must be one of: mermaid, dot, ascii\n");
		process.exitCode = 2;
		return;
	}

	let argsJson: Record<string, unknown> = {};
	if (parsed.argsJson !== null) {
		try {
			argsJson = parseWorkflowArgsJson(parsed.argsJson, "graph");
		} catch (err) {
			process.stderr.write(`${err.message}\n`);
			process.exitCode = 2;
			return;
		}
	}

	let filePath: string;
	try {
		filePath = await resolveWorkflowFile(parsed.filePath);
	} catch (err) {
		process.stderr.write(`Error: ${err?.message ?? String(err)}\n`);
		process.exitCode = 1;
		return;
	}

	try {
		const workflow = await loadWorkflowFile(filePath);
		const args = resolveWorkflowArgs(workflow.args, argsJson);
		const graph = renderWorkflowGraph({ workflow, format: parsed.format, args });
		process.stdout.write(graph);
		process.stdout.write("\n");
	} catch (err) {
		process.stderr.write(`Error: ${err?.message ?? String(err)}\n`);
		process.exitCode = 1;
	}
}

function isWorkflowGraphFormat(value: string): value is WorkflowGraphFormat {
	return value === "mermaid" || value === "dot" || value === "ascii";
}

async function handleRun({
	argv,
	registry,
	signal,
	forceTerminationSignal,
}: {
	argv;
	registry;
	signal: AbortSignal;
	forceTerminationSignal: AbortSignal;
}) {
	const parsed = parseRunArgs(argv);
	const { mode, argsJson } = parsed;
	const normalizedMode = normalizeMode(mode);
	if (!normalizedMode) {
		reportRunError(
			"human",
			"parse_error",
			new Error(`--mode must be "human" or "tool", got ${JSON.stringify(mode)}`),
		);
		return;
	}
	let target: Awaited<ReturnType<typeof prepareRunTarget>>;
	try {
		target = await prepareRunTarget(parsed);
	} catch (err) {
		reportRunError(normalizedMode, "parse_error", err);
		return;
	}
	const { rest, workflowFile, dryRun } = target;
	if (workflowFile) {
		let parsedArgs = {};
		if (argsJson !== null) {
			try {
				parsedArgs = parseWorkflowArgsJson(argsJson, "run");
			} catch (err) {
				reportRunError(normalizedMode, "parse_error", err, "");
				return;
			}
		}

		try {
			const output = await runWorkflowFile({
				filePath: workflowFile,
				args: parsedArgs,
				ctx: {
					stdin: process.stdin,
					stdout: process.stdout,
					stderr: process.stderr,
					env: process.env,
					mode: normalizedMode,
					registry,
					dryRun,
					signal,
					forceTerminationSignal,
				},
			});

			if (normalizedMode === "tool") {
				if (output.status === "needs_approval") {
					writeToolEnvelope({
						ok: true,
						status: "needs_approval",
						output: [],
						requiresApproval: output.requiresApproval ?? null,
						requiresInput: null,
					});
					return;
				}

				if (output.status === "needs_input") {
					writeToolEnvelope({
						ok: true,
						status: "needs_input",
						output: [],
						requiresApproval: null,
						requiresInput: output.requiresInput ?? null,
					});
					return;
				}

				writeToolEnvelope({
					ok: true,
					status: "ok",
					output: output.output,
					requiresApproval: null,
					requiresInput: null,
				});
				return;
			}

			if (output.status === "needs_approval" || output.status === "needs_input") {
				process.stdout.write(
					JSON.stringify(
						{
							status: output.status,
							output: [],
							requiresApproval: output.requiresApproval ?? null,
							requiresInput: output.requiresInput ?? null,
						},
						null,
						2,
					),
				);
				process.stdout.write("\n");
				return;
			}

			if (output.status === "ok" && output.output.length) {
				process.stdout.write(JSON.stringify(output.output, null, 2));
				process.stdout.write("\n");
			}
			return;
		} catch (err) {
			reportRunError(normalizedMode, "runtime_error", err);
			return;
		}
	}

	const pipelineString = rest.join(" ");

	let pipeline;
	try {
		pipeline = parsePipeline(pipelineString);
	} catch (err) {
		reportRunError(normalizedMode, "parse_error", err);
		return;
	}

	try {
		const output = await runPipeline({
			pipeline,
			registry,
			input: [],
			stdin: process.stdin,
			stdout: process.stdout,
			stderr: process.stderr,
			env: process.env,
			mode: normalizedMode,
			renderOutput: normalizedMode !== "tool",
			dryRun,
			signal,
			forceTerminationSignal,
			haltAfterStageOnAbort: true,
		});

		if (normalizedMode === "tool") {
			const finalized = await finalizePipelineToolRun({
				env: process.env,
				pipeline,
				output,
				signal,
			});
			writeToolEnvelope({
				ok: true,
				status: finalized.status,
				output: finalized.output,
				requiresApproval: finalized.requiresApproval,
				requiresInput: finalized.requiresInput,
			});
			return;
		}

		if (output.halted && isPipelineInputRequest(output.items)) {
			throw new Error("requestInput requires --mode tool when stdin is not interactive");
		}

		// Human mode: if the last command didn't render, print JSON.
		if (!output.rendered) {
			process.stdout.write(JSON.stringify(output.items, null, 2));
			process.stdout.write("\n");
		}
	} catch (err) {
		reportRunError(normalizedMode, "runtime_error", err);
	}
}

function reportRunError(
	mode: "human" | "tool",
	type: "parse_error" | "runtime_error",
	error: unknown,
	prefix = type === "parse_error" ? "Parse error: " : "Error: ",
) {
	const message = (error as { message?: string })?.message ?? String(error);
	if (mode === "tool") writeToolEnvelope({ ok: false, error: { type, message } });
	else process.stderr.write(`${prefix}${message}\n`);
	process.exitCode = type === "parse_error" ? 2 : 1;
}

async function prepareRunTarget(parsed: ReturnType<typeof parseRunArgs>) {
	const { rest, filePath, dryRun } = await resolveRunTarget(parsed);
	const workflowFile = filePath
		? await resolveWorkflowFile(filePath)
		: await detectWorkflowFile(rest);
	return { rest, workflowFile, dryRun };
}

function isPipelineInputRequest(items) {
	return (
		items.length === 1 && items[0]?.type === "input_request" && items[0]?.commandInput !== undefined
	);
}

function parseRunArgs(argv) {
	const rest = [];
	let mode = "human";
	let filePath = null;
	let argsJson = null;
	let dryRun = false;

	for (let i = 0; i < argv.length; i++) {
		const tok = argv[i];

		// Treat --dry-run as a Lobster flag only before positional command/pipeline
		// args begin. Once rest has started, the token may belong to the command.
		// Trailing workflow-file --dry-run is handled later after we can prove the
		// first positional token is actually a workflow file.
		if (tok === "--dry-run" && rest.length === 0) {
			dryRun = true;
			continue;
		}

		if (tok === "--mode") {
			mode = argv[i + 1] ?? "";
			i++;
			continue;
		}

		if (tok.startsWith("--mode=")) {
			mode = tok.slice("--mode=".length);
			continue;
		}

		if (tok === "--file") {
			const value = argv[i + 1];
			if (value) {
				filePath = value;
				i++;
			}
			continue;
		}

		if (tok.startsWith("--file=")) {
			filePath = tok.slice("--file=".length);
			continue;
		}

		if (tok === "--args-json") {
			// An empty or missing value is rejected later instead of falling back to defaults.
			argsJson = argv[i + 1] ?? "";
			i++;
			continue;
		}

		if (tok.startsWith("--args-json=")) {
			argsJson = tok.slice("--args-json=".length);
			continue;
		}

		rest.push(tok);
	}

	return { mode, rest, filePath, argsJson, dryRun };
}

function parseGraphArgs(argv: string[]) {
	const rest: string[] = [];
	let filePath: string | null = null;
	let format = "mermaid";
	let argsJson: string | null = null;
	let help = false;

	for (let i = 0; i < argv.length; i++) {
		const tok = argv[i];

		if (tok === "-h" || tok === "--help") {
			help = true;
			continue;
		}

		if (tok === "--file") {
			const value = argv[i + 1];
			if (value) {
				filePath = value;
				i++;
			}
			continue;
		}

		if (tok.startsWith("--file=")) {
			filePath = tok.slice("--file=".length);
			continue;
		}

		if (tok === "--format") {
			// An empty or missing value is rejected later instead of falling back to mermaid.
			format = argv[i + 1] ?? "";
			i++;
			continue;
		}

		if (tok.startsWith("--format=")) {
			format = tok.slice("--format=".length);
			continue;
		}

		if (tok === "--args-json") {
			// An empty or missing value is rejected later instead of falling back to defaults.
			argsJson = argv[i + 1] ?? "";
			i++;
			continue;
		}

		if (tok.startsWith("--args-json=")) {
			argsJson = tok.slice("--args-json=".length);
			continue;
		}

		rest.push(tok);
	}

	if (!filePath && rest.length > 0) {
		filePath = rest[0];
	}
	return { filePath, format, argsJson, help };
}

async function resolveRunTarget(parsed: {
	rest: string[];
	filePath: string | null;
	dryRun: boolean;
}) {
	if (parsed.filePath) return parsed;
	const restWithoutDryRun = parsed.rest.filter((token) => token !== "--dry-run");
	if (restWithoutDryRun.length === 1 && restWithoutDryRun.length !== parsed.rest.length) {
		try {
			const workflowFile = await resolveWorkflowFile(restWithoutDryRun[0]);
			return { ...parsed, filePath: workflowFile, rest: [], dryRun: true };
		} catch (err) {
			if (isWorkflowPathLike(restWithoutDryRun[0])) throw err;
			return parsed;
		}
	}
	return parsed;
}

function normalizeMode(mode: string): "human" | "tool" | null {
	return mode === "human" || mode === "tool" ? mode : null;
}

async function detectWorkflowFile(rest) {
	if (rest.length !== 1) return null;
	const candidate = rest[0];
	if (!candidate || candidate.includes("|")) return null;
	try {
		return await resolveWorkflowFile(candidate);
	} catch (err) {
		if (isWorkflowPathLike(candidate)) throw err;
		return null;
	}
}

const WORKFLOW_FILE_EXTENSIONS = [".lobster", ".yaml", ".yml", ".json"];

// Command names never contain a path separator or end in a workflow extension.
function isWorkflowPathLike(token: string) {
	if (/[\s|]/.test(token) || token.startsWith("-")) return false;
	const lower = token.toLowerCase();
	return /[\\/]/.test(token) || WORKFLOW_FILE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

async function resolveWorkflowFile(candidate) {
	const { promises: fsp } = await import("node:fs");
	const { resolve, extname, isAbsolute } = await import("node:path");
	const resolved = isAbsolute(candidate) ? candidate : resolve(process.cwd(), candidate);
	const stat = await fsp.stat(resolved);
	if (!stat.isFile()) throw new Error("Workflow path is not a file");

	const ext = extname(resolved).toLowerCase();
	if (!WORKFLOW_FILE_EXTENSIONS.includes(ext)) {
		throw new Error("Workflow file must end in .lobster, .yaml, .yml, or .json");
	}

	return resolved;
}

async function handleResume({
	argv,
	registry,
	signal,
	forceTerminationSignal,
}: {
	argv;
	registry;
	signal: AbortSignal;
	forceTerminationSignal: AbortSignal;
}) {
	let parsed;
	try {
		parsed = parseResumeArgs(argv);
	} catch (err) {
		writeToolEnvelope({
			ok: false,
			error: { type: "parse_error", message: err?.message ?? String(err) },
		});
		process.exitCode = 2;
		return;
	}

	let envelope;
	try {
		envelope = await resumeToolRequest({
			token: parsed.token ?? undefined,
			approvalId: parsed.approvalId ?? undefined,
			approved: parsed.approved,
			response: parsed.response,
			cancel: parsed.cancel,
			ctx: {
				cwd: process.cwd(),
				env: process.env,
				mode: "tool",
				stdin: process.stdin,
				stdout: process.stdout,
				stderr: process.stderr,
				registry,
				signal,
				forceTerminationSignal,
			},
		});
	} catch (err: any) {
		envelope = {
			ok: false,
			error: { type: "runtime_error", message: err?.message ?? String(err) },
		};
	}
	writeToolEnvelope(envelope);
	if (!envelope.ok) {
		process.exitCode = envelope.error?.type === "parse_error" ? 2 : 1;
	}
}

async function readVersion() {
	const { readFile } = await import("node:fs/promises");
	const { fileURLToPath } = await import("node:url");
	const { dirname, join } = await import("node:path");

	const here = dirname(fileURLToPath(import.meta.url));
	const pkgPath = join(here, "..", "..", "package.json");
	const pkg = JSON.parse(await readFile(pkgPath, "utf8"));
	return pkg.version ?? "0.0.0";
}

async function handleDoctor({
	argv,
	registry,
	signal,
	forceTerminationSignal,
}: {
	argv;
	registry;
	signal: AbortSignal;
	forceTerminationSignal: AbortSignal;
}) {
	const mode = "tool";
	const pipeline = "exec --json --shell 'echo [1]'";
	const output: any = await (async () => {
		try {
			const parsed = parsePipeline(pipeline);
			return await runPipeline({
				pipeline: parsed,
				registry,
				input: [],
				stdin: process.stdin,
				stdout: process.stdout,
				stderr: process.stderr,
				env: process.env,
				mode,
				signal,
				forceTerminationSignal,
				haltAfterStageOnAbort: true,
			});
		} catch (err: any) {
			return { error: err };
		}
	})();

	if (output?.error) {
		writeToolEnvelope({
			ok: false,
			error: { type: "doctor_error", message: output.error?.message ?? String(output.error) },
		});
		process.exitCode = 1;
		return;
	}

	writeToolEnvelope({
		ok: true,
		status: "ok",
		output: [
			{
				toolMode: true,
				protocolVersion: 1,
				version: await readVersion(),
				notes: argv.length ? argv : undefined,
			},
		],
		requiresApproval: null,
		requiresInput: null,
	});
}

function writeToolEnvelope(payload) {
	const envelope = {
		protocolVersion: 1,
		...payload,
	};
	process.stdout.write(JSON.stringify(envelope, null, 2));
	process.stdout.write("\n");
}

function helpText(commandNames: string[]) {
	return (
		`lobster — OpenClaw-native typed shell\n\n` +
		`Usage:\n` +
		`  lobster '<pipeline>'\n` +
		`  lobster run --mode tool '<pipeline>'\n` +
		`  lobster run path/to/workflow.lobster\n` +
		`  lobster run --file path/to/workflow.lobster --args-json '{...}'\n` +
		`  lobster run --dry-run --file path/to/workflow.lobster\n` +
		`  lobster run --dry-run '<pipeline>'\n` +
		`  lobster graph --file path/to/workflow.lobster --format mermaid\n` +
		`  lobster graph --file path/to/workflow.lobster --format dot\n` +
		`  lobster graph --file path/to/workflow.lobster --format ascii\n` +
		`  lobster resume --token <token> --approve yes|no\n` +
		`  lobster resume --token <token> --response-json '{...}'\n` +
		`  lobster resume --token <token> --cancel\n` +
		`  lobster doctor\n` +
		`  lobster version\n` +
		`  lobster help <command>\n\n` +
		`Flags:\n` +
		`  --dry-run  Validate and print the execution plan without running anything\n\n` +
		`Modes:\n` +
		`  - human (default): renderers can write to stdout\n` +
		`  - tool: prints a single JSON envelope for easy integration\n\n` +
		`Examples:\n` +
		`  lobster 'exec --json "echo [1,2,3]" | json'\n` +
		`  lobster run --mode tool 'exec --json "echo [1]" | approve --prompt "ok?"'\n\n` +
		`Commands:\n` +
		wrapCommandList([...commandNames, "graph"])
	);
}

// Built from the registry so new pipeline commands cannot go missing from the help.
function wrapCommandList(names: string[]) {
	const lines: string[] = [];
	let line = "";
	for (const name of names) {
		const next = line ? `${line}, ${name}` : name;
		if (line && next.length > 76) {
			lines.push(`${line},`);
			line = name;
		} else {
			line = next;
		}
	}
	lines.push(line);
	return lines.map((l) => `  ${l}\n`).join("");
}

function graphHelpText() {
	return (
		`lobster graph — render workflow step graphs\n\n` +
		`Usage:\n` +
		`  lobster graph --file path/to/workflow.lobster [--format mermaid|dot|ascii] [--args-json '{...}']\n` +
		`  lobster graph path/to/workflow.lobster [--format mermaid|dot|ascii]\n\n` +
		`Flags:\n` +
		`  --file       Workflow file path (.lobster, .yaml, .yml, .json)\n` +
		`  --format     Output format: mermaid (default), dot, ascii\n` +
		`  --args-json  JSON object used to resolve workflow args for labels\n`
	);
}
