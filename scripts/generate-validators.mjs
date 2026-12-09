import { writeFile } from "node:fs/promises";
import { Ajv } from "ajv";
import standaloneCode from "ajv/dist/standalone/index.js";

const artifactSchema = {
	type: "object",
	properties: {
		kind: { type: "string" },
		role: { type: "string" },
		name: { type: "string" },
		mimeType: { type: "string" },
		text: { type: "string" },
		data: {},
		uri: { type: "string" },
	},
	additionalProperties: true,
};

const payloadSchema = {
	type: "object",
	properties: {
		prompt: { type: "string", minLength: 1 },
		model: { type: "string", minLength: 1 },
		artifacts: { type: "array", items: artifactSchema },
		artifactHashes: { type: "array", items: { type: "string", minLength: 10 } },
		schemaVersion: { type: "string" },
		metadata: { type: "object", additionalProperties: true },
		outputSchema: { type: "object", additionalProperties: true },
		temperature: { type: "number" },
		maxOutputTokens: { type: "number" },
		retryContext: {
			type: "object",
			properties: {
				attempt: { type: "number" },
				validationErrors: { type: "array", items: { type: "string" } },
			},
			additionalProperties: false,
		},
	},
	required: ["prompt", "artifacts", "artifactHashes"],
	additionalProperties: false,
};

const responseSchema = {
	type: "object",
	properties: {
		ok: { type: "boolean" },
		result: {
			type: "object",
			properties: {
				runId: { type: "string" },
				model: { type: "string" },
				prompt: { type: "string" },
				status: { type: "string" },
				output: {
					type: "object",
					properties: {
						text: { type: "string" },
						data: {},
						format: { type: "string" },
					},
					required: [],
					additionalProperties: true,
				},
				usage: {
					type: "object",
					properties: {
						inputTokens: { type: "number" },
						outputTokens: { type: "number" },
						totalTokens: { type: "number" },
					},
					additionalProperties: true,
				},
				warnings: { type: "array", items: { type: "string" } },
				metadata: { type: "object", additionalProperties: true },
				diagnostics: { type: "object", additionalProperties: true },
			},
			required: ["output"],
			additionalProperties: true,
		},
		error: { type: "object", additionalProperties: true },
	},
	required: ["ok"],
	additionalProperties: true,
};

const ajv = new Ajv({ allErrors: true, strict: false, code: { source: true } });
ajv.addSchema(payloadSchema, "payload");
ajv.addSchema(responseSchema, "response");

await writeFile(
	new URL("../dist/src/commands/stdlib/llm_invoke.validators.cjs", import.meta.url),
	standaloneCode(ajv, { validatePayload: "payload", validateResponseEnvelope: "response" }),
);
