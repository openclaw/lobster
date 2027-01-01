import { completeCheckpoint, isStoredPipeline, publishCheckpoint } from "./state/checkpoint.js";
import { isConsumedResumeState, readStateJsonWithLock } from "./state/store.js";
import { compileCached } from "./validation.js";
import { validateCommandInputState, type CommandInputState } from "./input_request.js";

export type PipelineResumeState = {
	pipeline: Array<{
		name: string;
		args: Record<string, unknown>;
		execArgs?: Record<string, unknown>;
		raw: string;
	}>;
	resumeAtIndex: number;
	items: unknown[];
	haltType?: "approval_request" | "input_request";
	resumeMode?: "next_stage" | "same_stage";
	inputSchema?: unknown;
	prompt?: string;
	commandInput?: CommandInputState;
	supersededResumeStateKeys?: string[];
	createdAt: string;
};

type PipelineApprovalRequest = {
	type: "approval_request";
	prompt: string;
	items: unknown[];
	preview?: string;
};

type PipelineInputRequest = {
	type: "input_request";
	prompt: string;
	responseSchema: unknown;
	defaults?: unknown;
	subject?: unknown;
	items?: unknown[];
	commandInput?: CommandInputState;
};

type PipelineRunOutput = {
	items: unknown[];
	halted?: boolean;
	haltedAt?: { index: number } | null;
	executionStarted?: boolean;
};

type PipelineToolRunResolution =
	| {
			status: "needs_approval";
			output: [];
			requiresApproval: PipelineApprovalRequest & { resumeToken: string; approvalId?: string };
			requiresInput: null;
	  }
	| {
			status: "needs_input";
			output: [];
			requiresApproval: null;
			requiresInput: Omit<PipelineInputRequest, "items" | "commandInput"> & { resumeToken: string };
	  }
	| {
			status: "ok";
			output: unknown[];
			requiresApproval: null;
			requiresInput: null;
	  };

function extractPipelineHalt(output: PipelineRunOutput) {
	if (!output.halted || output.items.length !== 1) return null;
	const request = output.items[0] as PipelineApprovalRequest | PipelineInputRequest;
	return request?.type === "approval_request" || request?.type === "input_request" ? request : null;
}

export async function finalizePipelineToolRun(params: {
	env: Record<string, string | undefined>;
	pipeline: PipelineResumeState["pipeline"];
	output: PipelineRunOutput;
	previousStateKey?: string;
	previousState?: PipelineResumeState;
	previousStateConsumed?: boolean;
	restorePreviousStateOnAbort?: boolean;
	onPreviousStateRestored?: () => void;
	signal?: AbortSignal;
	assertInvocationCurrent?: () => void;
}): Promise<PipelineToolRunResolution> {
	params.signal?.throwIfAborted();
	const request = extractPipelineHalt(params.output);
	if (request) {
		try {
			params.assertInvocationCurrent?.();
			const haltedAt = params.output.haltedAt?.index ?? -1;
			const input = request.type === "input_request" ? request : null;
			const commandInput = input?.commandInput;
			const state: Omit<PipelineResumeState, "createdAt"> = {
				pipeline: params.pipeline,
				resumeAtIndex: commandInput ? haltedAt : haltedAt + 1,
				items:
					request.type === "approval_request"
						? request.items
						: commandInput
							? (request.items ?? [])
							: [],
				haltType: request.type,
				...(input
					? {
							resumeMode: commandInput ? "same_stage" : "next_stage",
							inputSchema: input.responseSchema,
						}
					: null),
				prompt: request.prompt,
				...(commandInput ? { commandInput } : null),
			};
			// Snapshot custom command fields before transferring checkpoint ownership.
			const approval = request.type === "approval_request" ? { ...request } : null;
			const inputRequest = input && {
				type: input.type,
				prompt: input.prompt,
				responseSchema: input.responseSchema,
				...(input.defaults !== undefined ? { defaults: input.defaults } : null),
				...(input.subject !== undefined ? { subject: input.subject } : null),
			};
			const checkpoint = await publishCheckpoint({
				kind: "pipeline-resume",
				env: params.env,
				state,
				approval: Boolean(approval),
				previousStateKey: params.previousStateKey,
				previousState: params.previousState,
				previousStateConsumed: params.previousStateConsumed,
				onPreviousStateRestored: params.onPreviousStateRestored,
				signal: params.signal,
				assertInvocationCurrent: params.assertInvocationCurrent,
			});
			if (approval) {
				return {
					status: "needs_approval",
					output: [],
					requiresApproval: { ...approval, ...checkpoint },
					requiresInput: null,
				};
			}
			return {
				status: "needs_input",
				output: [],
				requiresApproval: null,
				requiresInput: { ...inputRequest, resumeToken: checkpoint.resumeToken },
			};
		} catch (err) {
			if (!params.previousStateConsumed) await restorePreviousPipelineResumeState(params);
			throw err;
		}
	}

	params.signal?.throwIfAborted();
	if (params.previousStateKey) {
		try {
			const deleted = await completeCheckpoint({
				env: params.env,
				key: params.previousStateKey,
				state: params.previousState,
				consumed: params.previousStateConsumed,
				signal: params.signal,
				assertInvocationCurrent: params.assertInvocationCurrent,
			});
			if (!deleted) throw new Error("Pipeline resume state not found");
		} catch (err) {
			if (!params.previousStateConsumed) await restorePreviousPipelineResumeState(params);
			throw err;
		}
	}
	return {
		status: "ok",
		output: params.output.items,
		requiresApproval: null,
		requiresInput: null,
	};
}

async function restorePreviousPipelineResumeState({
	env,
	previousStateKey,
	previousState,
	restorePreviousStateOnAbort,
	onPreviousStateRestored,
	signal,
}: {
	env: Record<string, string | undefined>;
	previousStateKey?: string;
	previousState?: PipelineResumeState;
	restorePreviousStateOnAbort?: boolean;
	onPreviousStateRestored?: () => void;
	signal?: AbortSignal;
}) {
	if (!signal?.aborted || !restorePreviousStateOnAbort || !previousStateKey || !previousState) {
		return;
	}
	// Safe terminal cleanup restores its own claimed marker while still holding
	// the state lock. Never recreate a missing snapshot here: this caller may
	// have only observed it before another resume completed.
	if ((await readStateJsonWithLock({ env, key: previousStateKey, signal })) !== null) {
		onPreviousStateRestored?.();
	}
}

export async function loadPipelineResumeState(
	env: Record<string, string | undefined>,
	stateKey: string,
	signal?: AbortSignal,
) {
	const stored = await readStateJsonWithLock({ env, key: stateKey, signal });
	if (!stored || typeof stored !== "object" || isConsumedResumeState(stored)) {
		throw new Error("Pipeline resume state not found");
	}
	const data = stored as Partial<PipelineResumeState>;
	if (!isStoredPipeline(data.pipeline)) throw new Error("Invalid pipeline resume state");
	if (
		typeof data.resumeAtIndex !== "number" ||
		!Number.isInteger(data.resumeAtIndex) ||
		data.resumeAtIndex < 0 ||
		data.resumeAtIndex > data.pipeline.length
	) {
		throw new Error("Invalid pipeline resume state");
	}
	if (!Array.isArray(data.items)) throw new Error("Invalid pipeline resume state");
	if (
		data.supersededResumeStateKeys !== undefined &&
		(!Array.isArray(data.supersededResumeStateKeys) ||
			data.supersededResumeStateKeys.some((stateKey) => typeof stateKey !== "string"))
	) {
		throw new Error("Invalid pipeline resume state");
	}
	if (
		data.haltType !== undefined &&
		!["approval_request", "input_request"].includes(data.haltType)
	) {
		throw new Error("Invalid pipeline resume state");
	}
	if (data.resumeMode !== undefined && !["next_stage", "same_stage"].includes(data.resumeMode)) {
		throw new Error("Invalid pipeline resume state");
	}
	if (data.haltType === "input_request") {
		if (data.inputSchema === undefined || typeof data.prompt !== "string") {
			throw new Error("Invalid pipeline resume state");
		}
		if (data.resumeMode === "same_stage") {
			if (data.resumeAtIndex >= data.pipeline.length) {
				throw new Error("Invalid pipeline resume state");
			}
			data.commandInput = validateCommandInputState(data.commandInput);
		} else if (data.commandInput !== undefined) {
			throw new Error("Invalid pipeline resume state");
		}
	} else if (data.resumeMode === "same_stage" || data.commandInput !== undefined) {
		throw new Error("Invalid pipeline resume state");
	}
	return data as PipelineResumeState;
}

export function validatePipelineInputResponse(schema: unknown, response: unknown) {
	if (schema === undefined) {
		throw new Error("pipeline input response schema is missing");
	}
	let validator;
	try {
		validator = compileCached(schema as any);
	} catch {
		throw new Error("pipeline input response schema is invalid");
	}
	const ok = validator(response);
	if (ok) return;
	const first = validator.errors?.[0];
	const pathValue = first?.instancePath || "/";
	const reason = first?.message ? ` ${first.message}` : "";
	throw new Error(`pipeline input response failed schema validation at ${pathValue}:${reason}`);
}
