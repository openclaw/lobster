import { billableTokens } from "./cost_tracker.js";

// Only in-process objects carry this symbol. JSON fields cannot grant a replay exemption.
const LLM_PROVENANCE = Symbol("lobster.llm.provenance");
// Object spreads share this private identity; WeakSet tracking also works for frozen items.
const replayedCalls = new WeakSet<object>();

export type LlmProvenance = { cacheKey: string; replayed: boolean };

/**
 * Stamps provenance on a value this module is emitting. The property is enumerable so a
 * downstream `{ ...value }` keeps it, and `JSON.stringify` ignores symbol keys, so serialized
 * output — including what is written to the cache — is unchanged.
 */
function markProvenance<T extends object>(value: T, provenance: LlmProvenance): T {
	return Object.defineProperty(value, LLM_PROVENANCE, {
		value: provenance,
		enumerable: true,
		configurable: true,
	});
}

/** Mark both the item and usage so projections such as `pick model,usage` preserve provenance. */
export function markLlmItem<T extends { usage?: Record<string, unknown> | null }>(
	item: T,
	provenance: LlmProvenance,
): T {
	if (item.usage && typeof item.usage === "object") {
		markProvenance(item.usage as object, provenance);
	}
	return markProvenance(item, provenance);
}

/** Public cache keys and `replayed` fields are not trusted as billing provenance. */
export function llmProvenanceOf(value: unknown): LlmProvenance | null {
	if (!value || typeof value !== "object") return null;
	const provenance = (value as Record<symbol, unknown>)[LLM_PROVENANCE];
	if (!provenance || typeof provenance !== "object") return null;
	const { cacheKey, replayed } = provenance as LlmProvenance;
	if (typeof cacheKey !== "string" || typeof replayed !== "boolean") return null;
	return { cacheKey, replayed: replayed || replayedCalls.has(provenance) };
}

/** A billed live result becomes a replay wherever that same call identity is re-emitted. */
export function markLlmProvenanceReplayed(value: unknown) {
	if (!llmProvenanceOf(value)) return;
	replayedCalls.add((value as Record<symbol, object>)[LLM_PROVENANCE]);
}

/** Carry provenance only across a JSON round trip whose source is still held in-process. */
export function carryLlmProvenance(source: unknown, target: unknown) {
	if (!source || typeof source !== "object" || !target || typeof target !== "object") return;
	const provenance = llmProvenanceOf(source);
	if (provenance)
		markProvenance(target as object, { cacheKey: provenance.cacheKey, replayed: true });
	if (Array.isArray(source) || Array.isArray(target)) {
		if (!Array.isArray(source) || !Array.isArray(target)) return;
		for (let index = 0; index < Math.min(source.length, target.length); index++) {
			carryLlmProvenance(source[index], target[index]);
		}
		return;
	}
	for (const key of Object.keys(source)) {
		carryLlmProvenance(
			(source as Record<string, unknown>)[key],
			(target as Record<string, unknown>)[key],
		);
	}
}

/**
 * Restores private replay provenance on completed step results loaded from Lobster's own
 * workflow-resume state. Resume state is the narrow trusted boundary: ordinary command JSON
 * never reaches this helper, so copying a public cache key cannot suppress its usage record.
 */
export function restoreLlmProvenance(
	target: unknown,
	charges: readonly LlmOutstandingCharge[] | undefined,
) {
	if (!target || typeof target !== "object" || !Array.isArray(charges)) return;
	const settled = charges.filter(
		(charge) =>
			charge &&
			typeof charge === "object" &&
			typeof charge.cacheKey === "string" &&
			charge.cacheKey &&
			charge.usage &&
			typeof charge.usage === "object",
	);
	if (!settled.length) return;

	const visit = (value: unknown) => {
		if (!value || typeof value !== "object") return;
		if (Array.isArray(value)) {
			for (const item of value) visit(item);
			return;
		}

		const record = value as Record<string, unknown>;
		const cacheKey = typeof record.cacheKey === "string" ? record.cacheKey : null;
		const model = typeof record.model === "string" ? record.model : null;
		const usage = record.usage;
		if (cacheKey && usage && typeof usage === "object") {
			const matches = settled.some(
				(charge) =>
					charge.cacheKey === cacheKey &&
					(charge.model ?? null) === model &&
					sameBillableUsage(charge.usage, usage),
			);
			if (matches) {
				const provenance = { cacheKey, replayed: true };
				markProvenance(usage as object, provenance);
				markProvenance(record, provenance);
			}
		}

		for (const child of Object.values(record)) visit(child);
	};
	visit(target);
}

// Track provider charges separately from output: failed or suspended steps can lose their items.
export type LlmSpendLedger = {
	record: (cacheKey: string, charge?: LlmChargeCost) => void;
	claim: (cacheKey: string, cost?: LlmChargeCost) => LlmChargeCost | null;
	billCopy: (
		cacheKey: string | null,
		model: string | null,
		usage: Record<string, unknown>,
	) => boolean;
	outstanding: () => LlmOutstandingCharge[];
	restore: (charges: readonly LlmOutstandingCharge[] | undefined) => void;
	settled: () => LlmOutstandingCharge[];
	restoreSettled: (charges: readonly LlmOutstandingCharge[] | undefined) => void;
};

// Retain cost even if a renderer, input gate, or composed workflow consumes the item.
export type LlmChargeCost = {
	stepId?: string;
	model?: string | null;
	usage?: Record<string, unknown>;
};

// Older checkpoints may group multiple calls under a single cache key.
export type LlmOutstandingCharge = { cacheKey: string; count: number } & LlmChargeCost;

const MAX_CHARGE_KEYS = 256;
type Charges = Map<string, LlmChargeCost[]>;

function appendCharge(charges: Charges, cacheKey: string, charge: LlmChargeCost) {
	const calls = charges.get(cacheKey) ?? [];
	calls.push(charge);
	charges.set(cacheKey, calls);
	if (charges.size > MAX_CHARGE_KEYS) charges.delete(charges.keys().next().value);
}

function snapshotCharges(charges: Charges) {
	const result: LlmOutstandingCharge[] = [];
	for (const [cacheKey, calls] of charges) {
		for (const call of calls) result.push({ cacheKey, count: 1, ...call });
	}
	return result;
}

function restoreCharges(
	charges: readonly LlmOutstandingCharge[] | undefined,
	add: (key: string, cost: LlmChargeCost) => void,
) {
	if (!Array.isArray(charges)) return;
	for (const charge of charges) {
		if (!charge || typeof charge !== "object") continue;
		if (typeof charge.cacheKey !== "string" || !charge.cacheKey) continue;
		const count = Math.floor(Number(charge.count ?? 0));
		if (!Number.isFinite(count) || count < 1) continue;
		const cost = sanitizeChargeCost(charge);
		for (let i = 0; i < count; i++) add(charge.cacheKey, cost);
	}
}

export function createLlmSpendLedger(parent?: LlmSpendLedger | null): LlmSpendLedger {
	// Concurrent cache misses share a key but may cost different amounts.
	const unbilled: Charges = new Map();
	const billed: Charges = new Map();

	function settle(key: string, charge: LlmChargeCost) {
		appendCharge(billed, key, charge);
	}

	return {
		record(cacheKey: string, charge?: LlmChargeCost) {
			if (!cacheKey) return;
			parent?.record(cacheKey, charge);
			appendCharge(unbilled, cacheKey, { ...charge });
		},
		claim(cacheKey: string, cost?: LlmChargeCost) {
			const open = unbilled.get(cacheKey);
			if (!open?.length) return null;
			// Match the live attempt first. A retry under the same key can cost more.
			const own = cost
				? open.findIndex(
						(charge) =>
							(charge.model ?? null) === (cost.model ?? null) &&
							sameBillableUsage(charge.usage, cost.usage),
					)
				: -1;
			// Prefer priced calls over older checkpoints that omitted usage.
			const index =
				own >= 0
					? own
					: Math.max(
							open.findIndex((charge) => charge.usage !== undefined),
							0,
						);
			const [charge] = open.splice(index, 1);
			if (!open.length) unbilled.delete(cacheKey);
			settle(cacheKey, charge);
			return charge ?? {};
		},
		// Public JSON can settle a matching charge but cannot prove a replay exemption.
		billCopy(cacheKey: string | null, model: string | null, usage: Record<string, unknown>) {
			const isSameCall = (charge: LlmChargeCost) =>
				(charge.model ?? null) === model && sameBillableUsage(charge.usage, usage);
			// Only search across keys when the transformation dropped the key.
			for (const key of cacheKey === null ? [...unbilled.keys()] : [cacheKey]) {
				const open = unbilled.get(key);
				const index = open?.findIndex(isSameCall) ?? -1;
				if (!open || index < 0) continue;
				settle(key, open.splice(index, 1)[0]);
				if (!open.length) unbilled.delete(key);
				return true;
			}
			return true;
		},
		outstanding: () => snapshotCharges(unbilled),
		settled: () => snapshotCharges(billed),
		restore(charges) {
			// Restoring outstanding calls must also register them in the parent.
			restoreCharges(charges, (key, cost) => this.record(key, cost));
		},
		restoreSettled(charges) {
			restoreCharges(charges, settle);
		},
	};
}

/** Compare billable token counts, ignoring provenance and unbilled response metadata. */
function sameBillableUsage(left: unknown, right: unknown) {
	if (!left || typeof left !== "object" || !right || typeof right !== "object") return false;
	const billed = billableTokens(left as Record<string, unknown>);
	const other = billableTokens(right as Record<string, unknown>);
	return billed.inputTokens === other.inputTokens && billed.outputTokens === other.outputTokens;
}

function sanitizeChargeCost(cost: Record<string, unknown>): LlmChargeCost {
	const usage = cost.usage;
	if (!usage || typeof usage !== "object" || Array.isArray(usage)) return {};
	const numbers: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(usage)) {
		if (typeof value === "number" && Number.isFinite(value)) numbers[key] = value;
	}
	if (!Object.keys(numbers).length) return {};
	return {
		...(typeof cost.stepId === "string" ? { stepId: cost.stepId } : null),
		model: typeof cost.model === "string" ? cost.model : null,
		usage: numbers,
	};
}
