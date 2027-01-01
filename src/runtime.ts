import { execCommand } from "./commands/stdlib/exec.js";
import { streamOf } from "./streams.js";
import { createJsonRenderer } from "./renderers/json.js";
import type { LlmSpendLedger } from "./core/llm_accounting.js";
import {
	InputRequestSuspension,
	RequestInputResumeError,
	assertRequestInputResumeConsumed,
	createInputTracker,
	createStageRequestInput,
	type CommandInputResume,
} from "./input_request.js";

export async function runPipeline({
	pipeline,
	registry,
	stdin,
	stdout,
	stderr,
	env,
	mode = "human",
	renderOutput = true,
	input,
	cwd = undefined,
	llmAdapters = undefined,
	llmSpendLedger = undefined,
	signal = undefined,
	forceTerminationSignal = undefined,
	haltAfterStageOnAbort = false,
	dryRun = false,
	requestInputResume = undefined,
	requestInputEnabled = true,
	onExecutionStart = undefined,
	onNonRetryableSideEffect = undefined,
	assertInvocationCurrent = undefined,
	onUnsafeCommandDispatch = undefined,
}: {
	pipeline: any[];
	registry: any;
	stdin: any;
	stdout: any;
	stderr: any;
	env: any;
	mode?: string;
	renderOutput?: boolean;
	input?: any;
	cwd?: string | undefined;
	llmAdapters?: Record<string, any> | undefined;
	llmSpendLedger?: LlmSpendLedger | undefined;
	signal?: AbortSignal | undefined;
	forceTerminationSignal?: AbortSignal | undefined;
	haltAfterStageOnAbort?: boolean;
	dryRun?: boolean;
	requestInputResume?: CommandInputResume | undefined;
	requestInputEnabled?: boolean;
	onExecutionStart?: (() => void | Promise<void>) | undefined;
	onNonRetryableSideEffect?: (() => void) | undefined;
	assertInvocationCurrent?: (() => void) | undefined;
	onUnsafeCommandDispatch?: (() => void) | undefined;
}) {
	if (dryRun) {
		return dryRunPipeline({ pipeline, registry, stderr });
	}

	let stream = input ?? [];
	let rendered = false;
	const renderedItems: unknown[] = [];
	let halted = false;
	let haltedAt = null;
	let pipelineOutputStarted = false;
	let executionStarted = false;
	let executionStart: Promise<void> | undefined;
	const markExecutionStarted = async () => {
		if (executionStart) return executionStart;
		executionStart = (async () => {
			await onExecutionStart?.();
			executionStarted = true;
		})();
		return executionStart;
	};

	const baseCtx = {
		stdin,
		stdout,
		stderr,
		env,
		registry,
		mode,
		renderOutput,
		cwd,
		llmAdapters,
		// The ledger of live LLM calls this run has not billed yet, so a replay of one of them
		// can still be charged to the run that made it. Absent outside a cost-tracked run.
		llmSpendLedger,
		signal,
		forceTerminationSignal,
		onNonRetryableSideEffect,
		assertInvocationCurrent,
	};

	for (let idx = 0; idx < pipeline.length; idx++) {
		if (haltAfterStageOnAbort) signal?.throwIfAborted();
		const stage = pipeline[idx];
		const command = registry.get(stage.name);
		if (!command) {
			throw new Error(`Unknown command: ${stage.name}`);
		}
		if (command.meta?.resumeSafeBeforeInput !== true) {
			await markExecutionStarted();
		}

		const stageResume = idx === 0 ? requestInputResume : undefined;
		let commandActive = true;
		let inactiveReason: string | undefined;
		let commandOutputStarted = false;
		const isOutputStarted = () => pipelineOutputStarted || commandOutputStarted;
		// A lazy stage can lose the ability to suspend before it reads the next input.
		const inputTracker = createInputTracker(
			stream,
			() => requestInputEnabled && commandActive && !isOutputStarted(),
		);
		let stageFinished = false;
		async function finishStage({ assertResume = true, suppressCloseErrors = false } = {}) {
			if (stageFinished) return;
			stageFinished = true;
			commandActive = false;
			await inputTracker.close({ suppressErrors: suppressCloseErrors });
			if (assertResume) assertRequestInputResumeConsumed(stageResume);
		}
		const stageStdout = trackWritableOutput(stdout, () => {
			pipelineOutputStarted = true;
		});
		const ctx = {
			...baseCtx,
			stdout: stageStdout,
			render: createRecordingJsonRenderer(stageStdout, renderedItems),
		};
		const stageCtx = {
			...ctx,
			requestInput: requestInputEnabled
				? createStageRequestInput({
						ctx,
						stageIndex: idx,
						mode,
						inputTracker,
						isCommandActive: () => commandActive,
						getInactiveReason: () => inactiveReason,
						isOutputStarted,
						resume: stageResume,
						onResumedInput:
							command.meta?.resumeSafeAfterInput === true
								? undefined
								: async () => {
										await markExecutionStarted();
										assertInvocationCurrent?.();
										onUnsafeCommandDispatch?.();
									},
					})
				: createUnsupportedRequestInput(),
		};

		let result;
		try {
			assertInvocationCurrent?.();
			if (command.meta?.resumeSafeBeforeInput !== true) onUnsafeCommandDispatch?.();
			result = await command.run({
				input: inputTracker.iterable,
				args: stage.args,
				// A host's own exec, or its wrapper around this one, keeps control of args.
				...(command === execCommand && { execArgs: stage.execArgs }),
				ctx: stageCtx,
			});
		} catch (err) {
			await finishStage({ assertResume: false, suppressCloseErrors: true });
			if (haltForInputRequest(err)) break;
			assertNoUnconsumedResumeAfterError(stageResume, err);
			throw err;
		}

		if (result?.rendered) {
			rendered = true;
		}

		const terminalOutput = Boolean(result?.halt);
		let stageHalted = Boolean(terminalOutput || (haltAfterStageOnAbort && signal?.aborted));
		const output = result?.output;
		if (!output || Array.isArray(output)) {
			stream = output || [];
			await finishStage();
		} else {
			if (idx < pipeline.length - 1 && !terminalOutput) {
				commandActive = false;
				inactiveReason = "requestInput cannot suspend from lazy output before downstream stages";
				assertRequestInputResumeConsumed(stageResume);
			}

			// Both downstream and terminal reads can block on the same lazy iterator.
			const trackedOutput = trackCommandOutput(
				output,
				() => {
					commandOutputStarted = true;
				},
				() => assertRequestInputResumeConsumed(stageResume),
				(err) => assertNoUnconsumedResumeAfterError(stageResume, err),
				finishStage,
			);
			stream = haltAfterStageOnAbort
				? throwIfAbortedAfterDrain(trackedOutput, signal)
				: trackedOutput;
		}

		stageHalted ||= Boolean(haltAfterStageOnAbort && signal?.aborted);
		if (stageHalted) {
			halted = true;
			haltedAt = { index: idx, stage };
			break;
		}
	}

	const items = [];
	try {
		for await (const item of stream) items.push(item);
	} catch (err) {
		if (haltForInputRequest(err)) {
			items.length = 0;
			for await (const item of stream) items.push(item);
		} else {
			throw err;
		}
	}
	if (haltAfterStageOnAbort) signal?.throwIfAborted();
	assertRequestInputResumeConsumed(requestInputResume);

	return { items, rendered, renderedItems, halted, haltedAt, executionStarted };

	function haltForInputRequest(err: unknown) {
		if (!(err instanceof InputRequestSuspension)) return false;
		const stageIndex = err.stageIndex;
		halted = true;
		haltedAt = {
			index: stageIndex,
			stage: pipeline[stageIndex],
			inPlace: true,
		};
		stream = streamOf([err.request]);
		return true;
	}
}

function dryRunPipeline({
	pipeline,
	registry,
	stderr,
}: {
	pipeline: any[];
	registry: any;
	stderr: any;
}) {
	const lines: string[] = [];
	lines.push(`[DRY RUN] Pipeline (${pipeline.length} stage${pipeline.length !== 1 ? "s" : ""}):`);

	for (let idx = 0; idx < pipeline.length; idx++) {
		const stage = pipeline[idx];
		const command = registry.get(stage.name);
		if (!command) {
			throw new Error(`Unknown command: ${stage.name}`);
		}
		const args = previewArgs(command, stage);
		const formattedArgs = args ? formatStageArgs(args) : "";
		const argsStr = formattedArgs ? `  args: ${formattedArgs}` : "";
		lines.push(`  ${idx + 1}. ${stage.name}${argsStr}`);
	}

	lines.push("");
	stderr.write(lines.join("\n"));
	// Return rendered:true so the CLI does not print an empty JSON array to stdout.
	return {
		items: [],
		rendered: true,
		renderedItems: [],
		halted: false,
		haltedAt: null,
		executionStarted: false,
	};
}

/** Only built-in exec reads execArgs, so a replacement handler is shown its own arguments. */
function previewArgs(command: unknown, stage: any) {
	if (command !== execCommand || !stage.execArgs) return stage.args;
	const { "": direct, ...args } = stage.execArgs;
	return direct === true ? { ...args, _: ["--", ...args._] } : args;
}

function formatStageArgs(args: Record<string, unknown>) {
	const parts: string[] = [];
	for (const [key, value] of Object.entries(args)) {
		if (key === "_") {
			const positional = Array.isArray(value) ? value : [value];
			for (const v of positional) {
				if (v !== undefined && v !== null) parts.push(String(v));
			}
		} else {
			parts.push(`${key}=${typeof value === "string" ? value : JSON.stringify(value)}`);
		}
	}
	return parts.join(", ");
}

// Keep the original objects because rendering to JSON discards private billing marks.
function createRecordingJsonRenderer(stdout: any, collected: unknown[]) {
	const renderer = createJsonRenderer(stdout);
	return {
		...renderer,
		json(items: unknown) {
			if (Array.isArray(items)) collected.push(...items);
			else collected.push(items);
			return renderer.json(items);
		},
	};
}

function throwIfAbortedAfterDrain(input: AsyncIterable<unknown>, signal?: AbortSignal) {
	return (async function* () {
		const iterator = input[Symbol.asyncIterator]();
		let completed = false;
		try {
			while (true) {
				const next = await nextWithAbort(iterator, signal);
				if (next.done) {
					completed = true;
					break;
				}
				signal?.throwIfAborted();
				yield next.value;
			}
			signal?.throwIfAborted();
		} finally {
			if (!completed) await closeAfterAbortedRead(input, iterator, signal);
		}
	})();
}

type CancellableLazyOutput = {
	abort?: (reason?: unknown) => void | Promise<void>;
};

async function closeAfterAbortedRead(
	input: AsyncIterable<unknown>,
	iterator: AsyncIterator<unknown>,
	signal?: AbortSignal,
) {
	const cancellable = iterator as AsyncIterator<unknown> & CancellableLazyOutput;
	const inputCancellable = input as AsyncIterable<unknown> & CancellableLazyOutput;
	const abort = cancellable.abort ?? inputCancellable.abort;
	try {
		// A source that owns a pending timer, socket, or process can expose this
		// small cancellation hook. It must release the pending next() operation.
		if (signal?.aborted && abort) await abort(signal.reason);
		if (typeof iterator.return !== "function") return;
		const close = iterator.return();
		if (signal?.aborted && !abort) {
			// Legacy iterators cannot interrupt an in-flight next(). Keep the
			// existing prompt cancellation behavior, while resource-owning sources
			// opt into the abort hook above so their cleanup is awaited.
			void Promise.resolve(close).catch(() => {});
			return;
		}
		await close;
	} catch (err) {
		if (!signal?.aborted) throw err;
	}
}

async function nextWithAbort(iterator: AsyncIterator<unknown>, signal?: AbortSignal) {
	if (!signal) return iterator.next();
	signal.throwIfAborted();

	let onAbort!: () => void;
	const aborted = new Promise<never>((_resolve, reject) => {
		onAbort = () => {
			try {
				signal.throwIfAborted();
			} catch (err) {
				reject(err);
			}
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
	if (signal.aborted) onAbort();

	try {
		return await Promise.race([iterator.next(), aborted]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

function trackCommandOutput(
	output: AsyncIterable<unknown> | Iterable<unknown>,
	markOutput: () => void,
	assertResumeConsumed: () => void,
	assertNoUnconsumedResumeAfterError: (err: unknown) => void,
	finishStage: (options?: {
		assertResume?: boolean;
		suppressCloseErrors?: boolean;
	}) => Promise<void>,
) {
	const source = output as AsyncIterable<unknown> & CancellableLazyOutput & AsyncIterator<unknown>;
	let sourceIterator: AsyncIterator<unknown> | undefined;
	const tracked = (async function* () {
		let completed = false;
		try {
			if (typeof source[Symbol.asyncIterator] === "function") {
				sourceIterator = source[Symbol.asyncIterator]();
				const iteratorInput: AsyncIterable<unknown> = {
					[Symbol.asyncIterator]: () => sourceIterator!,
				};
				for await (const item of iteratorInput) {
					assertResumeConsumed();
					markOutput();
					yield item;
				}
			} else {
				for (const item of output as Iterable<unknown>) {
					assertResumeConsumed();
					markOutput();
					yield item;
				}
			}
			completed = true;
		} catch (err) {
			await finishStage({ assertResume: false, suppressCloseErrors: true });
			assertNoUnconsumedResumeAfterError(err);
			throw err;
		} finally {
			await finishStage({ assertResume: completed });
		}
	})();
	// Iterator-owned abort hooks are only discoverable after iterator acquisition.
	// A getter lets the abort-aware wrapper find that hook once a read is pending,
	// without performing acquisition outside the generator's guarded cleanup path.
	Object.defineProperty(tracked, "abort", {
		configurable: true,
		get() {
			const cancellationOwner =
				sourceIterator && typeof (sourceIterator as CancellableLazyOutput).abort === "function"
					? (sourceIterator as CancellableLazyOutput)
					: source;
			const abort = cancellationOwner.abort;
			return typeof abort === "function"
				? (reason?: unknown) => abort.call(cancellationOwner, reason)
				: undefined;
		},
	});
	return tracked;
}

function assertNoUnconsumedResumeAfterError(resume: CommandInputResume | undefined, err: unknown) {
	if (err instanceof RequestInputResumeError) return;
	assertRequestInputResumeConsumed(resume);
}

function trackWritableOutput(stdout: any, markOutput: () => void) {
	return new Proxy(stdout, {
		get(target, prop, receiver) {
			const value = Reflect.get(target, prop, receiver);
			if (prop === "write" || prop === "end") {
				return (...args: unknown[]) => {
					markOutput();
					return value.apply(target, args);
				};
			}
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

function createUnsupportedRequestInput() {
	const requestInput = async function requestInput() {
		throw new Error("requestInput is not supported in this pipeline context");
	};
	requestInput.getSuspendedState = function getSuspendedState() {
		return undefined;
	};
	return requestInput;
}
