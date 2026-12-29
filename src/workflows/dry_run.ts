import { parsePipeline } from "../parser.js";
import { resolveRetryConfig } from "../core/retry.js";
import { resolveArgsTemplate, evaluateCondition } from "./expressions.js";
import { createRecord, resolveInputValue } from "./values.js";
import { getStepExecution, isApprovalStep, isInputStep } from "./load.js";
import type { WorkflowStep, WorkflowStepResult, WorkflowRunResult } from "./types.js";

const outputRef = /\$[A-Za-z0-9_-]+\.(stdout|json)/;

function annotateOutputRefs(text: string) {
	return outputRef.test(text)
		? `${text}  [contains step output refs — unknown at plan time]`
		: text;
}

function dryRunStdinNote(stdin: unknown): string | null {
	if (typeof stdin !== "string") return null;
	const text = stdin.trim();
	if (/^\$[A-Za-z0-9_-]+\.(stdout|json)$/.test(text))
		return `${text}  [output unknown at plan time]`;
	return outputRef.test(text) ? annotateOutputRefs(text) : null;
}

const stepRef = /\$[A-Za-z0-9_-]+\.[A-Za-z0-9_]/;

/** Leaves what a preview can check: a step value can add words, or none, where it is used. */
function withoutStepRefs({ args, execArgs }: ReturnType<typeof parsePipeline>[number]) {
	if (!execArgs) return { args };
	const { _: command, ...options } = execArgs;
	if (stepRef.test(JSON.stringify(options))) return { args };
	return { args, execArgs: { ...options, _: command.filter((word) => !stepRef.test(word)) } };
}

function validatePipeline(
	text: string,
	registry: { get: (name: string) => any } | undefined,
	label: string,
	unknownCommand = "pipeline references unknown command",
) {
	if (!registry) throw new Error(`${label} requires a command registry for pipeline execution`);
	let deferred = false;
	for (const stage of parsePipeline(text)) {
		if (outputRef.test(stage.name)) {
			deferred = true;
			continue;
		}
		const command = registry.get(stage.name);
		if (!command) throw new Error(`${label} ${unknownCommand}: ${stage.name}`);
		command.resolveArgs?.(withoutStepRefs(stage));
	}
	return deferred;
}

function describePolicies(step: WorkflowStep, lines: string[]) {
	if (step.timeout_ms) lines.push(`     timeout: ${step.timeout_ms}ms`);
	if (step.on_error && step.on_error !== "stop") lines.push(`     on_error: ${step.on_error}`);
	if (step.retry) {
		const rc = resolveRetryConfig(step.retry);
		if (rc.max > 1) {
			lines.push(
				`     retry: up to ${rc.max} attempts, ${rc.backoff} backoff (base: ${rc.delay_ms}ms${rc.jitter ? ", jitter" : ""})`,
			);
		}
	}
}

function resolveDryRunTemplate(
	input: string,
	args: Record<string, unknown>,
	results: Record<string, WorkflowStepResult>,
) {
	const withArgs = resolveArgsTemplate(input, args);
	return withArgs.replace(/\$([A-Za-z0-9_-]+)\.(stdout|json|approved)/g, (match, id, field) => {
		if (field === "approved") {
			const step = results[id];
			if (!step) return match;
			return step.approved === true ? "true" : "false";
		}
		return match;
	});
}

export function dryRunWorkflow({
	steps,
	resolvedArgs,
	results,
	startIndex,
	ctx,
}: {
	steps: WorkflowStep[];
	resolvedArgs: Record<string, unknown>;
	results: Record<string, WorkflowStepResult>;
	startIndex: number;
	ctx: { stderr: NodeJS.WritableStream; registry?: { get: (name: string) => unknown } };
}): WorkflowRunResult {
	const lines: string[] = [];
	const totalSteps = steps.length - startIndex;
	lines.push(`[DRY RUN] Would execute ${totalSteps} step${totalSteps !== 1 ? "s" : ""}:\n`);

	for (let idx = startIndex; idx < steps.length; idx++) {
		const step = steps[idx];
		const num = idx - startIndex + 1;

		if (!evaluateCondition(step.when ?? step.condition, results)) {
			results[step.id] = { id: step.id, skipped: true };
			lines.push(`  ${num}. ${step.id}  [skipped — condition: false]`);
			continue;
		}

		if (isInputStep(step.input)) {
			lines.push(`  ${num}. ${step.id}  [input]`);
			lines.push(`     prompt: ${step.input.prompt}`);
			lines.push(`     [input required]`);
			results[step.id] = { id: step.id, response: { pending: true } };
			continue;
		}

		if (typeof step.for_each === "string" && Array.isArray(step.steps)) {
			lines.push(`  ${num}. ${step.id}  [for_each]`);
			const forEachRef = step.for_each;
			lines.push(`     for_each: ${annotateOutputRefs(forEachRef)}`);
			if (forEachRef.trim().startsWith("$")) {
				try {
					resolveInputValue(forEachRef, resolvedArgs, results);
				} catch (err: any) {
					throw new Error(`Workflow step ${step.id} for_each: ${err?.message ?? String(err)}`);
				}
			}
			const dryItemVar = step.item_var ?? "item";
			const dryIndexVar = step.index_var ?? "index";
			lines.push(`     item_var: ${dryItemVar}, index_var: ${dryIndexVar}`);
			if (step.batch_size) lines.push(`     batch_size: ${step.batch_size}`);
			if (step.pause_ms) lines.push(`     pause_ms: ${step.pause_ms}`);
			lines.push(`     sub-steps: ${step.steps.length}`);

			const loopScopedResults = createRecord(results);
			loopScopedResults[dryItemVar] = { id: dryItemVar, json: { _placeholder: true } };
			loopScopedResults[dryIndexVar] = { id: dryIndexVar, json: 0 };
			for (let subIdx = 0; subIdx < step.steps.length; subIdx++) {
				const sub = step.steps[subIdx];
				if (!evaluateCondition(sub.when ?? sub.condition, loopScopedResults)) {
					lines.push(`       ${subIdx + 1}. ${sub.id}  [skipped — condition: false]`);
					loopScopedResults[sub.id] = { id: sub.id, skipped: true };
					continue;
				}
				if (sub.stdin !== undefined && sub.stdin !== null) {
					try {
						resolveInputValue(sub.stdin, resolvedArgs, loopScopedResults);
					} catch (err: any) {
						throw new Error(
							`Workflow step ${step.id} for_each sub-step ${sub.id} stdin: ${err?.message ?? String(err)}`,
						);
					}
				}
				const subExec = getStepExecution(sub);
				if (subExec.kind === "shell") {
					const command = resolveDryRunTemplate(subExec.value, resolvedArgs, loopScopedResults);
					lines.push(`       ${subIdx + 1}. ${sub.id}  [shell] run: ${command}`);
				} else if (subExec.kind === "pipeline") {
					const pipelineText = resolveDryRunTemplate(
						subExec.value,
						resolvedArgs,
						loopScopedResults,
					);
					validatePipeline(
						pipelineText,
						ctx.registry,
						`Workflow step ${step.id} for_each sub-step ${sub.id}`,
						"pipeline: unknown command",
					);
					lines.push(`       ${subIdx + 1}. ${sub.id}  [pipeline] pipeline: ${pipelineText}`);
				} else {
					lines.push(`       ${subIdx + 1}. ${sub.id}  [no-op]`);
				}
				loopScopedResults[sub.id] = { id: sub.id };
			}
			describePolicies(step, lines);
			results[step.id] = { id: step.id };
			continue;
		}

		// Reject missing references, but allow earlier steps whose output is still unknown.
		if (step.stdin !== undefined && step.stdin !== null) {
			try {
				resolveInputValue(step.stdin, resolvedArgs, results);
			} catch (err: any) {
				throw new Error(`Workflow step ${step.id} stdin: ${err?.message ?? String(err)}`);
			}
		}

		const execution = getStepExecution(step);

		const stdinNote = dryRunStdinNote(step.stdin);

		if (execution.kind === "parallel") {
			lines.push(`  ${num}. ${step.id}  [parallel]`);
			lines.push(`     wait: ${step.parallel?.wait ?? "all"}`);
			if (step.parallel?.timeout_ms) {
				lines.push(`     timeout: ${step.parallel.timeout_ms}ms`);
			}
			for (const branch of step.parallel?.branches ?? []) {
				const branchShell = typeof branch.run === "string" ? branch.run : branch.command;
				if (typeof branch.pipeline === "string" && branch.pipeline.trim()) {
					const pipelineText = resolveDryRunTemplate(branch.pipeline, resolvedArgs, results);
					validatePipeline(pipelineText, ctx.registry, `Parallel branch ${branch.id}`);
					lines.push(`     branch ${branch.id}: [pipeline] ${annotateOutputRefs(pipelineText)}`);
				} else if (typeof branchShell === "string" && branchShell.trim()) {
					const command = resolveDryRunTemplate(branchShell, resolvedArgs, results);
					lines.push(`     branch ${branch.id}: [shell] ${annotateOutputRefs(command)}`);
				} else {
					lines.push(`     branch ${branch.id}: [no-op]`);
				}
				results[branch.id] = { id: branch.id };
			}
		} else if (execution.kind === "workflow") {
			const workflowPath = resolveDryRunTemplate(execution.value, resolvedArgs, results);
			lines.push(`  ${num}. ${step.id}  [workflow]`);
			lines.push(`     workflow: ${annotateOutputRefs(workflowPath)}`);
			if (step.workflow_args && typeof step.workflow_args === "object") {
				const argKeys = Object.keys(step.workflow_args);
				if (argKeys.length) {
					lines.push(`     args: ${argKeys.join(", ")}`);
				}
			}
		} else if (execution.kind === "shell") {
			const command = resolveDryRunTemplate(execution.value, resolvedArgs, results);
			lines.push(`  ${num}. ${step.id}  [shell]`);
			lines.push(`     run: ${annotateOutputRefs(command)}`);
		} else if (execution.kind === "pipeline") {
			const pipelineText = resolveDryRunTemplate(execution.value, resolvedArgs, results);
			const deferred = validatePipeline(pipelineText, ctx.registry, `Workflow step ${step.id}`);
			lines.push(`  ${num}. ${step.id}  [pipeline]`);
			lines.push(`     pipeline: ${annotateOutputRefs(pipelineText)}`);
			if (deferred) {
				lines.push("     [command validation deferred — stage name depends on step output]");
			}
		} else {
			lines.push(`  ${num}. ${step.id}  [no-op]`);
		}

		if (stdinNote) lines.push(`     stdin: ${stdinNote}`);
		describePolicies(step, lines);
		if (isApprovalStep(step.approval)) {
			lines.push(`     [approval required]`);
		}

		// Assume approval for downstream conditions, leaving stdout and json unknown.
		results[step.id] = isApprovalStep(step.approval)
			? { id: step.id, approved: true }
			: { id: step.id };
	}

	lines.push("");
	ctx.stderr.write(lines.join("\n"));
	return { status: "ok", output: [] };
}
