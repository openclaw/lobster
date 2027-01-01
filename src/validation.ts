import { AsyncLocalStorage } from "node:async_hooks";
import { isPromise } from "node:util/types";
import { Ajv, type AnySchema, type ErrorObject } from "ajv";

import { stableStringify } from "./state/store.js";

export type SchemaValidator = {
	(value: unknown): boolean;
	errors?: Pick<ErrorObject, "instancePath" | "message">[] | null;
};

type SchemaCompiler = (
	schema: AnySchema,
	options: { scope: object; allErrors: boolean; addUsedSchema: boolean },
) => SchemaValidator;

const compilerScope = new AsyncLocalStorage<SchemaCompiler>();

export function withSchemaCompiler<T>(compiler: SchemaCompiler, callback: () => T): T {
	if (typeof compiler !== "function") throw new TypeError("Expected a schema compiler");
	return compilerScope.run(compiler, callback);
}

export function hasSchemaCompiler(): boolean {
	return compilerScope.getStore() !== undefined;
}

function invalidResult(result: unknown, message: string): never {
	if (isPromise(result)) void result.catch(() => {});
	throw new TypeError(message);
}

function synchronousValidator(validate: SchemaValidator): SchemaValidator {
	if (typeof validate !== "function") invalidResult(validate, "Expected a schema validator");
	const check: SchemaValidator = (value) => {
		const valid = validate(value);
		if (typeof valid !== "boolean") invalidResult(valid, "Schema validators must return a boolean");
		check.errors = valid ? null : validate.errors;
		return valid;
	};
	return check;
}

export const sharedAjv = new Ajv({
	allErrors: false,
	strict: false,
	// User-provided schemas may repeat `$id` across runs/resumes.
	addUsedSchema: false,
});

function memoizeCompiler(compile: (schema: AnySchema) => SchemaValidator) {
	const cache = new Map<string, SchemaValidator>();
	return (schema: AnySchema) => {
		const key = stableStringify(schema);
		let validator = cache.get(key);
		if (!validator) {
			validator = compile(schema);
			cache.set(key, validator);
		}
		return validator;
	};
}

/**
 * Build a memoized `compile()` for a given Ajv instance.
 *
 * Calling `ajv.compile(schema)` per request leaks SchemaEnv / closure graphs
 * that Ajv retains indefinitely (issue #96). Memoization
 * eliminates the leak for the common case where the same schema is recompiled
 * across calls.
 *
 * Cache key is the stable JSON serialization of the schema, which catches
 * structurally-identical schemas across reloads even when keys are inserted
 * in different orders.
 *
 * Each Ajv instance gets its own cache because compiled validators are not
 * interchangeable across different Ajv configurations.
 */
export function createCompileCached(ajv: Ajv) {
	const native = memoizeCompiler((schema) => ajv.compile(schema));
	const hosts = new WeakMap<SchemaCompiler, typeof native>();
	return function compileCached(schema: AnySchema): SchemaValidator {
		const compiler = compilerScope.getStore();
		if (!compiler) return native(schema);
		let compile = hosts.get(compiler);
		if (!compile) {
			const options = Object.freeze({
				scope: Object.freeze({}),
				allErrors: ajv.opts.allErrors === true,
				addUsedSchema: ajv.opts.addUsedSchema !== false,
			});
			compile = memoizeCompiler((input) => synchronousValidator(compiler(input, options)));
			hosts.set(compiler, compile);
		}
		return compile(schema);
	};
}

/** Memoized compile bound to the module-level `sharedAjv` instance. */
export const compileCached = createCompileCached(sharedAjv);
