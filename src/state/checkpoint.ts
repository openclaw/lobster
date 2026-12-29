import { randomUUID } from "node:crypto";
import { encodeToken } from "../token.js";
import {
	cleanupApprovalIndexByStateKey,
	consumeResumeState,
	createApprovalIndex,
	deleteResumeStateWithRollback,
	deleteStateJson,
	findApprovalIdByStateKey,
	isConsumedResumeState,
	readStateJsonWithLock,
	restoreConsumedResumeState,
	writeStateJson,
} from "./store.js";

type Env = Record<string, string | undefined>;

type Checkpoint = {
	kind: "workflow-file" | "pipeline-resume";
	env: Env;
	state: object;
	approval: boolean;
	previousStateKey?: string | null;
	previousState?: { supersededResumeStateKeys?: string[] } | null;
	previousStateConsumed?: boolean;
	signal?: AbortSignal;
	assertInvocationCurrent?: () => void;
	onPreviousStateRestored?: () => void;
};

// Publish the successor before retiring its predecessor. Only the invocation that
// claimed the predecessor can roll it back if the host retires this request.
export async function publishCheckpoint(params: Checkpoint) {
	const { kind, env, previousStateKey, previousState, signal, assertInvocationCurrent } = params;
	const prefix = kind === "workflow-file" ? "workflow_resume_" : "pipeline_resume_";
	const stateKey = prefix + randomUUID();
	const superseded = new Set(previousState?.supersededResumeStateKeys);
	if (previousStateKey) superseded.add(previousStateKey);
	let saved = false;
	let previousApprovalId: string | null = null;
	let claimId: string | undefined;
	try {
		signal?.throwIfAborted();
		assertInvocationCurrent?.();
		await writeStateJson({
			env,
			key: stateKey,
			value: {
				...params.state,
				supersededResumeStateKeys: [...superseded].filter(Boolean),
				createdAt: new Date().toISOString(),
			},
			signal,
			atomicWriteOptions: { assertInvocationCurrent },
		});
		saved = true;
		signal?.throwIfAborted();
		assertInvocationCurrent?.();

		let approvalId: string | null = null;
		if (params.approval) {
			approvalId = await createApprovalIndex({
				env,
				stateKey,
				options: { assertInvocationCurrent },
			});
			signal?.throwIfAborted();
			assertInvocationCurrent?.();
		}

		if (previousStateKey && !params.previousStateConsumed) {
			previousApprovalId = await findApprovalIdByStateKey({ env, stateKey: previousStateKey });
			assertInvocationCurrent?.();
		}
		claimId = await claimPredecessor(params, stateKey);
		assertInvocationCurrent?.();
		const resumeToken = encodeToken({ protocolVersion: 1, v: 1, kind, stateKey });
		if (previousStateKey && previousStateKey !== stateKey) {
			await cleanupApprovalIndexByStateKey({ env, stateKey: previousStateKey }).catch(() => {});
		}
		assertInvocationCurrent?.();
		return { resumeToken, ...(approvalId ? { approvalId } : null) };
	} catch (err) {
		try {
			if (claimId && previousStateKey && previousState) {
				const restored = await restoreConsumedResumeState({
					env,
					key: previousStateKey,
					expectedState: previousState,
					claimId,
					approvalId: previousApprovalId ?? undefined,
				}).catch(() => false);
				if (restored) params.onPreviousStateRestored?.();
			}
		} finally {
			if (saved || signal?.aborted || assertInvocationCurrent) {
				await cleanupApprovalIndexByStateKey({ env, stateKey }).catch(() => {});
				await deleteStateJson({ env, key: stateKey }).catch(() => {});
			}
		}
		throw err;
	}
}

async function claimPredecessor(
	{
		env,
		kind,
		previousStateKey: key,
		previousState,
		previousStateConsumed,
		signal,
		assertInvocationCurrent,
	}: Checkpoint,
	stateKey: string,
) {
	// An unsafe dispatch already owns the consumed marker. Never reclaim it from a stale snapshot.
	if (!key || key === stateKey || previousStateConsumed) {
		signal?.throwIfAborted();
		assertInvocationCurrent?.();
		return;
	}
	const claim =
		previousState && (await consumeResumeState({ env, key, expectedState: previousState, signal }));
	if (!claim?.consumed) {
		throw new Error(
			kind === "workflow-file"
				? "Workflow resume state not found"
				: "Pipeline resume state not found",
		);
	}
	try {
		signal?.throwIfAborted();
		assertInvocationCurrent?.();
		return claim.claimId;
	} catch (err) {
		await restoreConsumedResumeState({
			env,
			key,
			expectedState: previousState,
			claimId: claim.claimId,
		}).catch(() => {});
		throw err;
	}
}

export async function completeCheckpoint({
	env,
	key,
	state,
	consumed,
	signal,
	assertInvocationCurrent,
}: {
	env: Env;
	key: string;
	state: Checkpoint["previousState"];
	consumed?: boolean;
	signal?: AbortSignal;
	assertInvocationCurrent?: () => void;
}) {
	// Once dispatch has claimed the marker it is safe to remove it immediately.
	// Otherwise the final deletion must still be reversible on cancellation.
	if (consumed) {
		signal?.throwIfAborted();
		await deleteStateJson({ env, key, signal });
		signal?.throwIfAborted();
		await cleanupSupersededResumeStates(env, state?.supersededResumeStateKeys);
		return true;
	}
	await cleanupSupersededResumeStates(env, state?.supersededResumeStateKeys);
	assertInvocationCurrent?.();
	return deleteResumeStateWithRollback({
		env,
		key,
		expectedState: state,
		signal,
		assertInvocationCurrent,
	});
}

async function cleanupSupersededResumeStates(env: Env, stateKeys: string[] | undefined) {
	for (const key of stateKeys ?? []) {
		try {
			// A restored predecessor is still executable and must survive cleanup.
			if (isConsumedResumeState(await readStateJsonWithLock({ env, key }))) {
				await deleteStateJson({ env, key });
			}
		} catch {
			// Retained consumed markers cannot be replayed.
		}
	}
}

export function isStoredPipeline(pipeline: unknown): boolean {
	return (
		Array.isArray(pipeline) &&
		pipeline.every(
			(stage) =>
				stage &&
				typeof stage === "object" &&
				typeof stage.name === "string" &&
				stage.name.length > 0 &&
				stage.args &&
				typeof stage.args === "object" &&
				!Array.isArray(stage.args) &&
				typeof stage.raw === "string" &&
				(stage.execArgs === undefined ||
					(Array.isArray(stage.execArgs?._) &&
						stage.execArgs._.every((arg) => typeof arg === "string"))),
		)
	);
}
