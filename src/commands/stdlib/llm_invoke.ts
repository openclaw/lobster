import { streamOf } from "../../streams.js";
import { markLlmItem } from "../../core/llm_accounting.js";
import type { LlmSpendLedger, LlmProvenance } from "../../core/llm_accounting.js";
import path from "node:path";
import { promises as fsp } from "node:fs";
import { createHash } from "node:crypto";
import { Ajv } from "ajv";
import { validatePayload, validateResponseEnvelope } from "./llm_invoke.validators.cjs";

import {
	defaultStateDir,
	diffAndStore,
	ensureDirectory,
	atomicWriteWasPublished,
	isJsonSyntaxError,
	readStateJsonWithLock,
	stableStringify,
	withFileLock,
	writeFileAtomic,
} from "../../state/store.js";
import { createCompileCached, hasSchemaCompiler, type SchemaValidator } from "../../validation.js";
import type { LobsterCommand } from "../types.js";
import { httpResponseLimitFromEnv, readResponseTextCapped } from "../../read_response_text.js";

const ajv = new Ajv({ allErrors: true, strict: false });
const compileCachedLocal = createCompileCached(ajv);

const DEFAULT_MAX_VALIDATION_RETRIES = 1;
const STATE_VERSION = 1;
// Identity version of the response cache key. See computeCacheKey.
const CACHE_KEY_VERSION = 2;

type LlmResponseEnvelope = {
	ok: boolean;
	result?: LlmResponse | null;
	error?: { message?: string } | null;
};

type LlmResponse = {
	runId?: string | null;
	model?: string | null;
	prompt?: string | null;
	status?: string | null;
	output?: {
		text?: string | null;
		data?: any;
		format?: string | null;
	} | null;
	usage?: Record<string, unknown> | null;
	warnings?: string[] | null;
	metadata?: Record<string, unknown> | null;
	diagnostics?: Record<string, unknown> | null;
};

type NormalizedInvocationItem = {
	kind: string;
	runId: string | null;
	prompt: string | null;
	model: string | null;
	schemaVersion: string | null;
	status: string;
	cacheKey: string;
	artifactHashes: string[];
	output: { format: string | null; text: string | null; data: any };
	usage: Record<string, unknown> | null;
	metadata: Record<string, unknown> | null;
	warnings: string[] | null;
	diagnostics: Record<string, unknown> | null;
	createdAt: string;
	source: string;
	cached: boolean;
	// Set only when a stored item is re-emitted, so consumers can tell a replay from a live
	// call. `source` cannot carry that: a direct adapter's source is its provider name.
	replayed?: boolean;
	attemptCount: number;
};

// Calls with no reported usage must not consume a later priced charge.
function recordLiveCharge(ctx: any, cacheKey: string, item: NormalizedInvocationItem) {
	if (!item.usage || typeof item.usage !== "object") return;
	ledgerFrom(ctx)?.record(cacheKey, {
		model: typeof item.model === "string" ? item.model : null,
		usage: item.usage,
	});
}

function ledgerFrom(ctx: any): LlmSpendLedger | null {
	const ledger = ctx?.llmSpendLedger;
	if (!ledger || typeof ledger !== "object") return null;
	return typeof ledger.record === "function" && typeof ledger.claim === "function" ? ledger : null;
}

type CacheEntry = {
	items: NormalizedInvocationItem[];
	cacheKey: string;
	storedAt: string;
};

type CommandConfig = {
	name: string;
	defaultProvider?: string | null;
	description: string;
	helpTitle: string;
	helpConfig: string[];
	helpExamples: string[];
	source?: string;
};

type Invocation = {
	payload: Record<string, any>;
	signal?: AbortSignal;
	assertInvocationCurrent?: () => void;
};

type Adapter = {
	source: string;
	invoke: (params: Invocation) => Promise<LlmResponseEnvelope>;
};

type DirectInvoke = (
	params: Invocation & { env: NodeJS.ProcessEnv; args: Record<string, unknown>; ctx: unknown },
) => Promise<LlmResponseEnvelope>;
type DirectAdapter = DirectInvoke | { source?: string; invoke: DirectInvoke };

export const llmInvokeCommand = createLlmInvokeCommand({
	name: "llm.invoke",
	description: "Call a configured LLM adapter with typed payloads and caching",
	helpTitle: "llm.invoke — call a configured LLM adapter with caching and schema validation",
	helpConfig: [
		"Provider resolution order: --provider, LOBSTER_LLM_PROVIDER, then environment auto-detect.",
		"Built-in providers: openclaw, pi, http.",
		"OpenClaw provider uses OPENCLAW_URL (CLAWD_URL also supported) and OPENCLAW_TOKEN.",
		"Pi provider uses LOBSTER_PI_LLM_ADAPTER_URL and is intended to be supplied by a Pi extension.",
		"Generic http provider uses LOBSTER_LLM_ADAPTER_URL and optional LOBSTER_LLM_ADAPTER_TOKEN.",
	],
	helpExamples: [
		"llm.invoke --prompt 'Write summary'",
		"llm.invoke --provider openclaw --model claude-3-sonnet --prompt 'Write summary'",
		"cat artifacts.json | llm.invoke --provider pi --prompt 'Score each item'",
		"... | llm.invoke --prompt 'Plan next steps' --output-schema '{\"type\":\"object\"}'",
	],
});

export const llmTaskInvokeCommand = createLlmInvokeCommand({
	name: "llm_task.invoke",
	defaultProvider: "openclaw",
	description: "Backward-compatible alias for llm.invoke using the OpenClaw adapter",
	helpTitle: "llm_task.invoke — backward-compatible alias for llm.invoke using OpenClaw",
	helpConfig: [
		"Requires OPENCLAW_URL (or CLAWD_URL) and optionally OPENCLAW_TOKEN.",
		"Use llm.invoke for new workflows and non-OpenClaw adapters.",
	],
	helpExamples: [
		"llm_task.invoke --prompt 'Write summary'",
		"llm_task.invoke --model claude-3-sonnet --prompt 'Write summary'",
		"cat artifacts.json | llm_task.invoke --prompt 'Score each item'",
	],
	source: "clawd",
});

function createLlmInvokeCommand(config: CommandConfig): LobsterCommand {
	return {
		name: config.name,
		meta: {
			description: config.description,
			argsSchema: {
				type: "object",
				properties: {
					provider: {
						type: "string",
						description: "LLM adapter provider (openclaw, pi, http). Optional if auto-detected.",
					},
					token: {
						type: "string",
						description: "Optional bearer token for providers that support it.",
					},
					prompt: { type: "string", description: "Primary prompt / instructions" },
					model: {
						type: "string",
						description: "Model identifier. Optional; adapter defaults may apply if omitted.",
					},
					"artifacts-json": { type: "string", description: "JSON array of artifacts to send" },
					"metadata-json": { type: "string", description: "JSON object of metadata to include" },
					"output-schema": { type: "string", description: "JSON schema LLM output must satisfy" },
					"schema-version": { type: "string", description: "Logical schema version for caching" },
					"max-validation-retries": {
						type: "number",
						description:
							"Extra model calls allowed after the first when schema validation fails (default 1)",
					},
					temperature: { type: "number", description: "Sampling temperature" },
					"max-output-tokens": { type: "number", description: "Max completion tokens" },
					"state-key": {
						type: "string",
						description: "Run-state key override (else LOBSTER_RUN_STATE_KEY)",
					},
					refresh: { type: "boolean", description: "Bypass run-state + cache" },
					"disable-cache": { type: "boolean", description: "Skip persistent cache" },
					_: { type: "array", items: { type: "string" } },
				},
				required: [],
			},
			sideEffects: ["calls_llm"],
		},
		help() {
			const lines = [
				config.helpTitle,
				"",
				"Usage:",
				...config.helpExamples.map((example) => `  ${example}`),
				"",
				"Features:",
				"  - Typed payload validation before invoking the adapter.",
				"  - Run-state + file cache so resumes do not re-call the LLM.",
				"  - Optional JSON-schema enforcement, retried at most --max-validation-retries times",
				"    after the first call.",
				"",
				"Config:",
				...config.helpConfig.map((line) => `  - ${line}`),
			];
			return `${lines.join("\n")}\n`;
		},
		async run({ input, args, ctx }) {
			return runLlmInvoke({ input, args, ctx, config });
		},
	} satisfies LobsterCommand;
}

async function runLlmInvoke({
	input,
	args,
	ctx,
	config,
}: {
	input: AsyncIterable<any>;
	args: any;
	ctx: any;
	config: CommandConfig;
}) {
	const env = ctx.env ?? process.env;
	const signal: AbortSignal | undefined = ctx?.signal;
	// Run-state and cache hits return before any adapter call, so a cancelled run
	// would otherwise still finish as a success.
	throwIfCancelled(signal);
	const provider = resolveProvider(args, env, config.defaultProvider, ctx);
	const adapter = resolveAdapter({ provider, env, args, config, ctx });
	const prompt = extractPrompt(args);
	if (!prompt) throw new Error(`${config.name} requires --prompt or positional text`);

	const model = resolveEnvString(args.model, ["LOBSTER_LLM_MODEL", "LLM_TASK_MODEL"], env, "");
	const schemaVersion = resolveEnvString(
		args["schema-version"],
		["LOBSTER_LLM_SCHEMA_VERSION", "LLM_TASK_SCHEMA_VERSION"],
		env,
		"v1",
	);
	const maxOutputTokens = parseOptionalNumber(args["max-output-tokens"]);
	const temperature = parseOptionalNumber(args.temperature);
	const providedArtifacts = parseJsonArray(
		args["artifacts-json"],
		`${config.name} --artifacts-json`,
	);
	const metadataObject = parseJsonObject(args["metadata-json"], `${config.name} --metadata-json`);
	const userOutputSchema = parseJsonObject(args["output-schema"], `${config.name} --output-schema`);
	const maxValidationRetriesRaw =
		args["max-validation-retries"] ??
		getFirstEnv(env, ["LOBSTER_LLM_VALIDATION_RETRIES", "LLM_TASK_VALIDATION_RETRIES"]);
	const maxValidationRetries = userOutputSchema
		? Math.max(
				0,
				Number.isFinite(Number(maxValidationRetriesRaw))
					? Number(maxValidationRetriesRaw)
					: DEFAULT_MAX_VALIDATION_RETRIES,
			)
		: 0;
	const disableCache = flag(args["disable-cache"]);
	const forceRefresh = flag(
		args.refresh ?? getFirstEnv(env, ["LOBSTER_LLM_FORCE_REFRESH", "LLM_TASK_FORCE_REFRESH"]),
	);
	const stateKey = String(args["state-key"] ?? env.LOBSTER_RUN_STATE_KEY ?? "").trim() || null;

	const inputArtifacts: any[] = [];
	for await (const item of input) inputArtifacts.push(item);
	// Draining pipeline input waits on the upstream step, so a timeout can fire
	// here. Re-check before the reuse lookups below can answer with a success.
	throwIfCancelled(signal);

	const normalizedArtifacts = [...inputArtifacts, ...providedArtifacts].map(normalizeArtifact);
	const artifactHashes = normalizedArtifacts.map(hashArtifact);
	const nativeKey = computeCacheKey({
		provider,
		prompt,
		model,
		schemaVersion,
		artifactHashes,
		outputSchema: userOutputSchema,
		temperature,
		maxOutputTokens,
	});

	const hostSchema = hasSchemaCompiler() ? userOutputSchema : null;
	const native = { cacheKey: nativeKey, stateEnv: env };
	const target = hostSchema
		? {
				cacheKey: `host-${nativeKey}`,
				stateEnv: { LOBSTER_STATE_DIR: path.join(defaultStateDir(env), "llm-host") },
			}
		: native;
	const accepts = (items: NormalizedInvocationItem[], validator: SchemaValidator) =>
		items.length > 0 && items.every((item) => item?.output && validator(item.output.data ?? null));
	const replay = (
		entry: Pick<CacheEntry, "cacheKey" | "items"> | null,
		source: "run_state" | "cache",
	) => {
		throwIfCancelled(signal);
		if (!entry) return null;
		if (hostSchema) {
			const valid = accepts(entry.items, compileCachedLocal(hostSchema));
			throwIfCancelled(signal);
			if (!valid) return null;
		}
		const provenance: LlmProvenance = { cacheKey: entry.cacheKey, replayed: true };
		return {
			output: streamOf(
				entry.items.map((item) =>
					markLlmItem({ ...item, source, cached: true, replayed: true }, provenance),
				),
			),
		};
	};

	if (!forceRefresh) {
		for (const { cacheKey, stateEnv } of hostSchema ? [target, native] : [native]) {
			if (stateKey) {
				const stored = await readReusableLlmState(stateEnv, stateKey, signal);
				const result = replay(pickReusableState(stored, cacheKey, config.name), "run_state");
				if (result) return result;
			}

			if (!disableCache) {
				const cache = await readCacheEntry(env, cacheKey, config.name, signal);
				const result = replay(cache, "cache");
				if (result) return result;
			}
		}
	}

	const payload: Record<string, any> = {
		prompt,
		...(model ? { model } : null),
		artifacts: normalizedArtifacts,
		artifactHashes,
	};
	if (metadataObject) payload.metadata = metadataObject;
	if (userOutputSchema) payload.outputSchema = userOutputSchema;
	if (schemaVersion) payload.schemaVersion = schemaVersion;
	if (Number.isFinite(maxOutputTokens ?? NaN)) payload.maxOutputTokens = Number(maxOutputTokens);
	if (Number.isFinite(temperature ?? NaN)) payload.temperature = Number(temperature);

	if (!validatePayload(payload)) {
		throw new Error(`${config.name} payload invalid: ${ajv.errorsText(validatePayload.errors)}`);
	}

	const { cacheKey, stateEnv } = target;
	const validator = userOutputSchema ? compileCachedLocal(userOutputSchema) : null;
	let attempt = 0;
	let lastValidationErrors: string[] = [];

	while (true) {
		throwIfCancelled(signal);
		attempt += 1;
		if (attempt > 1) {
			payload.retryContext = {
				attempt,
				...(lastValidationErrors.length ? { validationErrors: lastValidationErrors } : null),
			};
		} else {
			delete payload.retryContext;
		}

		let responseEnvelope: LlmResponseEnvelope;
		try {
			ctx.signal?.throwIfAborted();
			ctx.assertInvocationCurrent?.();
			responseEnvelope = await abortable(
				adapter.invoke({
					payload,
					signal: ctx.signal,
					assertInvocationCurrent: ctx.assertInvocationCurrent,
				}),
				signal,
			);
			ctx.signal?.throwIfAborted();
		} catch (err: any) {
			// Cancellation is the caller's error, not an adapter failure: surface it
			// as an abort so workflow timeout and abort handling still recognizes it,
			// rather than wrapping it in a "request failed" adapter error.
			if (signal?.aborted) throw asCancellation(err, signal);
			throw new Error(`${config.name} request failed: ${err?.message ?? String(err)}`);
		}

		if (!validateResponseEnvelope(responseEnvelope)) {
			throw new Error(`${config.name} received invalid response envelope`);
		}

		if (responseEnvelope.ok !== true) {
			const message = responseEnvelope.error?.message ?? "llm adapter returned an error";
			throw new Error(`${config.name} remote error: ${message}`);
		}

		const normalized = normalizeResult({
			envelope: responseEnvelope,
			cacheKey,
			schemaVersion,
			artifactHashes,
			source: adapter.source,
			attempt,
			itemKind: config.name,
		});
		const live: LlmProvenance = { cacheKey, replayed: false };
		for (const item of normalized) markLlmItem(item, live);
		// Rejected attempts and failed cache writes can still incur provider charges.
		recordLiveCharge(ctx, cacheKey, normalized[0]);
		if (!validator || accepts(normalized, validator)) {
			ctx.signal?.throwIfAborted();
			await persistOutputs({
				env: stateEnv,
				stateKey,
				cacheKey,
				items: normalized,
				stateType: config.name,
				signal: ctx.signal,
				assertInvocationCurrent: ctx.assertInvocationCurrent,
				afterStore: disableCache
					? undefined
					: () =>
							writeCacheEntry(
								env,
								cacheKey,
								normalized,
								config.name,
								ctx.signal,
								ctx.assertInvocationCurrent,
							),
			});
			return { output: streamOf(normalized) };
		}

		lastValidationErrors = collectAjvErrors(validator.errors);
		if (attempt > maxValidationRetries) {
			throw new Error(
				`${config.name} output failed schema validation: ${lastValidationErrors.join("; ")}`,
			);
		}
	}
}

// Preserve the host's reason while identifying cancellation to workflow retry policies.
function cancellationError(signal: AbortSignal): unknown {
	const reason: any = signal.reason;
	if (reason === undefined || reason === null) {
		return new DOMException("The operation was aborted.", "AbortError");
	}
	if (reason?.name === "AbortError" || reason?.code === "ABORT_ERR") return reason;
	const message =
		typeof reason?.message === "string" && reason.message ? reason.message : String(reason);
	const error: any = new Error(message, { cause: reason });
	error.name = "AbortError";
	error.code = "ABORT_ERR";
	return error;
}

/** Rethrow `err` when it already reads as cancellation, else the run's reason. */
function asCancellation(err: any, signal: AbortSignal): unknown {
	if (err?.name === "AbortError" || err?.code === "ABORT_ERR") return err;
	return cancellationError(signal);
}

function throwIfCancelled(signal?: AbortSignal): void {
	if (signal?.aborted) throw cancellationError(signal);
}

/**
 * Reject as soon as the run is cancelled instead of waiting for `promise`.
 * HTTP adapters are cancelled at the socket, but an injected `ctx.llmAdapters`
 * adapter may ignore `ctx.signal` entirely; without this, one of those keeps a
 * timed-out step waiting for as long as it likes.
 */
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(cancellationError(signal));
		// Observe `promise` before anything can settle the wrapper, including the
		// already-aborted case below. An adapter can cancel the run from inside its own
		// `invoke` and reject afterwards; rejecting here without watching that promise
		// leaves the rejection unhandled, which ends the process under Node's default
		// handling -- long after this step was cancelled cleanly.
		promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
		if (signal.aborted) {
			onAbort();
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

function resolveProvider(args: any, env: any, defaultProvider?: string | null, ctx?: any): string {
	const explicit = String(args.provider ?? env.LOBSTER_LLM_PROVIDER ?? "")
		.trim()
		.toLowerCase();
	if (explicit) {
		if (explicit === "openclaw" || explicit === "pi" || explicit === "http") {
			return explicit;
		}
		if (getDirectAdapter(ctx, explicit)) {
			return explicit;
		}
		throw new Error(`Unsupported llm provider: ${explicit}`);
	}
	if (defaultProvider) return defaultProvider;
	const directAdapters =
		ctx?.llmAdapters && typeof ctx.llmAdapters === "object"
			? Object.keys(ctx.llmAdapters).filter((key) => getDirectAdapter(ctx, key))
			: [];
	if (directAdapters.length === 1) return directAdapters[0];
	if (String(env.LOBSTER_PI_LLM_ADAPTER_URL ?? "").trim()) return "pi";
	if (String(env.OPENCLAW_URL ?? env.CLAWD_URL ?? "").trim()) return "openclaw";
	if (String(env.LOBSTER_LLM_ADAPTER_URL ?? "").trim()) return "http";
	throw new Error(
		"llm.invoke could not resolve a provider. Set --provider or LOBSTER_LLM_PROVIDER",
	);
}

function resolveAdapter({
	provider,
	env,
	args,
	config,
	ctx,
}: {
	provider: string;
	env: any;
	args: any;
	config: CommandConfig;
	ctx: any;
}): Adapter {
	const direct = getDirectAdapter(ctx, provider);
	if (direct) {
		const invoke = typeof direct === "function" ? direct : direct.invoke;
		return {
			source: typeof direct === "function" ? provider : (direct.source ?? provider),
			async invoke({ payload, signal, assertInvocationCurrent }) {
				return invoke({ env, args, payload, ctx, signal, assertInvocationCurrent });
			},
		};
	}

	const maxResponseBytes = httpResponseLimitFromEnv(env);
	if (provider === "openclaw") {
		const openclawUrl = String(env.OPENCLAW_URL ?? env.CLAWD_URL ?? "").trim();
		if (!openclawUrl) {
			throw new Error(`${config.name} requires OPENCLAW_URL (or CLAWD_URL) for provider=openclaw`);
		}
		const endpoint = new URL("/tools/invoke", openclawUrl);
		const token = String(args.token ?? env.OPENCLAW_TOKEN ?? env.CLAWD_TOKEN ?? "").trim();
		return {
			source: config.source ?? provider,
			async invoke({ payload, signal, assertInvocationCurrent }) {
				return invokeOpenClawAdapter({
					endpoint,
					token,
					payload,
					signal,
					maxResponseBytes,
					assertInvocationCurrent,
				});
			},
		};
	}

	const urlKey = provider === "pi" ? "LOBSTER_PI_LLM_ADAPTER_URL" : "LOBSTER_LLM_ADAPTER_URL";
	const tokenKey = provider === "pi" ? "LOBSTER_PI_LLM_ADAPTER_TOKEN" : "LOBSTER_LLM_ADAPTER_TOKEN";
	const adapterUrl = String(env[urlKey] ?? "").trim();
	if (!adapterUrl) throw new Error(`${config.name} requires ${urlKey} for provider=${provider}`);
	const token = String(args.token ?? env[tokenKey] ?? "").trim();
	return {
		source: config.source ?? provider,
		async invoke({ payload, signal, assertInvocationCurrent }) {
			return invokeHttpAdapter({
				endpoint: buildAdapterEndpoint(adapterUrl),
				maxResponseBytes,
				token,
				payload,
				signal,
				assertInvocationCurrent,
			});
		},
	};
}

function getDirectAdapter(ctx: any, provider: string): DirectAdapter | null {
	const adapters = ctx?.llmAdapters;
	if (!adapters || typeof adapters !== "object") return null;
	const adapter = adapters[provider];
	if (typeof adapter === "function") return adapter as DirectAdapter;
	if (adapter && typeof adapter === "object" && typeof adapter.invoke === "function") {
		return adapter as DirectAdapter;
	}
	return null;
}

function buildAdapterEndpoint(rawUrl: string) {
	const endpoint = new URL(rawUrl);
	if (endpoint.pathname === "/" || endpoint.pathname === "") {
		endpoint.pathname = "/invoke";
	}
	return endpoint;
}

type HttpInvocation = Invocation & { endpoint: URL; token: string; maxResponseBytes?: number };

async function postAdapterJson(
	{ endpoint, token, signal, maxResponseBytes, assertInvocationCurrent }: HttpInvocation,
	body: unknown,
) {
	assertInvocationCurrent?.();
	const res = await fetch(endpoint, {
		method: "POST",
		signal,
		headers: {
			"content-type": "application/json",
			...(token ? { authorization: `Bearer ${token}` } : null),
		},
		body: JSON.stringify(body),
	});
	const text = await readResponseTextCapped(res, maxResponseBytes);
	if (!res.ok) throw new Error(`${res.status} ${res.statusText}: ${text.slice(0, 400)}`);
	try {
		return text ? JSON.parse(text) : null;
	} catch {
		throw new Error("Response was not JSON");
	}
}

async function invokeOpenClawAdapter(request: HttpInvocation) {
	const { payload } = request;
	// Keep validation local: gateway schema errors discard the JSON needed for retries.
	const prompt = [
		payload.prompt,
		...(payload.outputSchema
			? ["Return JSON matching this JSON Schema: " + JSON.stringify(payload.outputSchema)]
			: []),
		...(payload.retryContext
			? ["Correct the previous validation failure: " + JSON.stringify(payload.retryContext)]
			: []),
	].join("\n\n");
	const parsed = await postAdapterJson(request, {
		tool: "llm-task",
		action: "invoke",
		args: {
			prompt,
			input: payload.artifacts,
			model: payload.model,
			temperature: payload.temperature,
			maxTokens: payload.maxOutputTokens,
		},
	});
	if (parsed?.ok !== true) {
		throw new Error(
			"openclaw adapter error: " + (parsed?.error?.message ?? "Invalid gateway response"),
		);
	}
	const result = parsed.result;
	const details = result?.details;
	if (
		result?.isError ||
		!details ||
		typeof details !== "object" ||
		!Object.hasOwn(details, "json")
	) {
		throw new Error("openclaw adapter received invalid llm-task result");
	}
	return {
		ok: true,
		result: {
			prompt: payload.prompt,
			...(typeof details.model === "string" ? { model: details.model } : {}),
			output: { format: "json", text: JSON.stringify(details.json), data: details.json },
		},
	} satisfies LlmResponseEnvelope;
}

async function invokeHttpAdapter(request: HttpInvocation) {
	const parsed = await postAdapterJson(request, request.payload);
	if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && "ok" in parsed) {
		return parsed as LlmResponseEnvelope;
	}
	return { ok: true, result: parsed } as LlmResponseEnvelope;
}

function resolveEnvString(raw: any, envKeys: string[], env: any, fallback: string) {
	if (raw !== undefined && raw !== null && String(raw).trim()) return String(raw).trim();
	const fromEnv = getFirstEnv(env, envKeys);
	if (fromEnv && String(fromEnv).trim()) return String(fromEnv).trim();
	return fallback;
}

function getFirstEnv(env: any, keys: string[]) {
	for (const key of keys) {
		if (env?.[key] !== undefined && env?.[key] !== null && String(env[key]).trim()) {
			return env[key];
		}
	}
	return undefined;
}

function extractPrompt(args: any) {
	if (args.prompt) return String(args.prompt);
	if (Array.isArray(args._) && args._.length) {
		return args._.join(" ");
	}
	return "";
}

function parseJsonArray(raw: any, label: string) {
	if (!raw) return [];
	try {
		const parsed = JSON.parse(String(raw));
		if (!Array.isArray(parsed)) throw new Error("must be array");
		return parsed;
	} catch {
		throw new Error(`${label} must be a JSON array`);
	}
}

function parseJsonObject(raw: any, label: string) {
	if (!raw) return null;
	try {
		const parsed = JSON.parse(String(raw));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error("must be an object");
		}
		return parsed;
	} catch {
		throw new Error(`${label} must be a JSON object`);
	}
}

function parseOptionalNumber(value: any) {
	if (value === undefined || value === null) return null;
	const num = Number(value);
	return Number.isFinite(num) ? num : null;
}

function flag(value: any) {
	if (value === undefined || value === null) return false;
	if (typeof value === "boolean") return value;
	if (typeof value === "string") {
		const normalized = value.trim().toLowerCase();
		if (["false", "0", "no"].includes(normalized)) return false;
		if (["true", "1", "yes"].includes(normalized)) return true;
	}
	return Boolean(value);
}

function normalizeArtifact(raw: any) {
	if (raw && typeof raw === "object" && !Array.isArray(raw)) {
		return raw;
	}
	if (typeof raw === "string") {
		return { kind: "text", text: raw };
	}
	if (typeof raw === "number" || typeof raw === "boolean") {
		return { kind: "text", text: String(raw) };
	}
	return { kind: "json", data: raw };
}

function hashArtifact(artifact: any) {
	const stable = stableStringify(artifact);
	return createHash("sha256").update(stable).digest("hex");
}

function computeCacheKey({
	provider,
	prompt,
	model,
	schemaVersion,
	artifactHashes,
	outputSchema,
	temperature,
	maxOutputTokens,
}: {
	provider: string;
	prompt: string;
	model: string;
	schemaVersion: string;
	artifactHashes: string[];
	outputSchema: any;
	temperature: number | null;
	maxOutputTokens: number | null;
}) {
	// Omitted sampling controls have a distinct identity. Bump CACHE_KEY_VERSION when the fields change.
	const payload = {
		cacheKeyVersion: CACHE_KEY_VERSION,
		provider,
		prompt,
		model: model || `${provider}-default`,
		schemaVersion,
		artifactHashes,
		outputSchema: outputSchema ?? null,
		// The same predicate that decides whether each parameter is sent to the adapter.
		temperature: Number.isFinite(temperature ?? NaN) ? Number(temperature) : null,
		maxOutputTokens: Number.isFinite(maxOutputTokens ?? NaN) ? Number(maxOutputTokens) : null,
	};
	return createHash("sha256").update(stableStringify(payload)).digest("hex");
}

function normalizeResult({
	envelope,
	cacheKey,
	schemaVersion,
	artifactHashes,
	source,
	attempt,
	itemKind,
}: {
	envelope: LlmResponseEnvelope;
	cacheKey: string;
	schemaVersion: string;
	artifactHashes: string[];
	source: string;
	attempt: number;
	itemKind: string;
}): NormalizedInvocationItem[] {
	const result = envelope.result ?? {};
	const output = result.output ?? {};
	const item: NormalizedInvocationItem = {
		kind: itemKind,
		runId: result.runId ?? null,
		prompt: result.prompt ?? null,
		model: result.model ?? null,
		schemaVersion,
		status: String(result.status ?? "completed"),
		cacheKey,
		artifactHashes,
		output: {
			format: output.format ?? (output.data ? "json" : "text"),
			text: output.text ?? null,
			data: output.data ?? null,
		},
		usage: result.usage ?? null,
		metadata: result.metadata ?? null,
		warnings: result.warnings ?? null,
		diagnostics: result.diagnostics ?? null,
		createdAt: new Date().toISOString(),
		source,
		cached:
			source !== "remote" &&
			source !== "openclaw" &&
			source !== "clawd" &&
			source !== "pi" &&
			source !== "http",
		attemptCount: attempt,
	};
	return [item];
}

async function persistOutputs({
	env,
	stateKey,
	cacheKey,
	items,
	stateType,
	signal,
	assertInvocationCurrent,
	afterStore,
}: {
	env: any;
	stateKey: string | null;
	cacheKey: string;
	items: NormalizedInvocationItem[];
	stateType: string;
	signal?: AbortSignal;
	assertInvocationCurrent?: () => void;
	afterStore?: () => Promise<void>;
}) {
	if (!stateKey) {
		await afterStore?.();
		return;
	}
	const record = {
		type: stateType,
		version: STATE_VERSION,
		cacheKey,
		items,
		storedAt: new Date().toISOString(),
	};
	await diffAndStore({
		env,
		key: stateKey,
		value: record,
		signal,
		atomicWriteOptions: { assertInvocationCurrent },
		afterStore,
	});
}

async function readReusableLlmState(env: any, stateKey: string, signal?: AbortSignal) {
	try {
		return await readStateJsonWithLock({ env, key: stateKey, signal });
	} catch (err: any) {
		if (isJsonSyntaxError(err)) return null;
		throw err;
	}
}

function pickReusableState(stored: any, cacheKey: string, stateType: string) {
	if (!stored || typeof stored !== "object") return null;
	if (stored.type !== stateType) return null;
	if (stored.cacheKey !== cacheKey) return null;
	if (!Array.isArray(stored.items)) return null;
	return { cacheKey, items: stored.items as NormalizedInvocationItem[] };
}

function collectAjvErrors(errors: SchemaValidator["errors"]) {
	if (!errors?.length) return [];
	return errors.map((err) => `${err.instancePath || "/"} ${err.message ?? ""}`.trim());
}

async function readCacheEntry(
	env: any,
	key: string,
	cacheNamespace: string,
	signal?: AbortSignal,
): Promise<CacheEntry | null> {
	const filePath = path.join(getCacheDir(env), cacheNamespace, `${key}.json`);
	const read = async () => {
		try {
			const text = await fsp.readFile(filePath, "utf8");
			const parsed = JSON.parse(text) as Partial<CacheEntry>;
			if (parsed?.cacheKey !== key || !Array.isArray(parsed.items)) return null;
			return parsed as CacheEntry;
		} catch (err: any) {
			if (err?.code === "ENOENT") return null;
			if (isJsonSyntaxError(err)) return null;
			throw err;
		}
	};
	try {
		return await withFileLock({ filePath, signal, task: read });
	} catch (err: any) {
		if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
		// A cache mounted read-only cannot have an active local writer because a
		// writer first creates the same coordination lock. Preserve its reusable
		// entries instead of requiring a lock-directory write for a read.
		if (["EACCES", "EPERM", "EROFS"].includes(err?.code)) return read();
		throw err;
	}
}

async function writeCacheEntry(
	env: any,
	key: string,
	items: NormalizedInvocationItem[],
	cacheNamespace: string,
	signal?: AbortSignal,
	assertInvocationCurrent?: () => void,
) {
	const dir = path.join(getCacheDir(env), cacheNamespace);
	signal?.throwIfAborted();
	await ensureDirectory(dir);
	const filePath = path.join(dir, `${key}.json`);
	const content =
		JSON.stringify({ items, cacheKey: key, storedAt: new Date().toISOString() }, null, 2) + "\n";
	await withFileLock({
		filePath,
		signal,
		task: async () => {
			let previousContent: Buffer | null = null;
			try {
				previousContent = await fsp.readFile(filePath);
			} catch (err: any) {
				if (err?.code !== "ENOENT") throw err;
			}
			const restorePreviousContent = async () => {
				// No cache reader or competing cache writer can observe this entry
				// until this lock is released. Restore an entry replaced by a refresh;
				// only remove the just-published file when none existed beforehand.
				if (previousContent === null) await fsp.rm(filePath, { force: true });
				else await writeFileAtomic(filePath, previousContent);
			};
			let cacheWasPublished = false;
			try {
				signal?.throwIfAborted();
				const result = await writeFileAtomic(filePath, content, {
					signal,
					assertInvocationCurrent,
				});
				cacheWasPublished = true;
				if (result?.signalAbortedAfterCommit || signal?.aborted) {
					await restorePreviousContent();
					cacheWasPublished = false;
					signal?.throwIfAborted();
					throw new Error("LLM cache publication cancelled");
				}
			} catch (err) {
				if (cacheWasPublished || atomicWriteWasPublished(err)) {
					await restorePreviousContent();
				}
				throw err;
			}
		},
	});
}

function getCacheDir(env: any) {
	if (env?.LOBSTER_CACHE_DIR) return String(env.LOBSTER_CACHE_DIR);
	return path.join(process.cwd(), ".lobster-cache");
}
