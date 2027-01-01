import test from "node:test";
import assert from "node:assert/strict";
import { Ajv } from "ajv";

import { withSchemaCompiler } from "../src/core/index.js";
import { createCompileCached } from "../src/validation.js";

test("compileCached reuses validators for structurally equivalent schemas", () => {
	const ajv = new Ajv({ strict: false });
	const compile = ajv.compile.bind(ajv);
	let compileCount = 0;

	ajv.compile = ((schema) => {
		compileCount += 1;
		return compile(schema);
	}) as typeof ajv.compile;

	const compileCached = createCompileCached(ajv);
	const first = compileCached({
		type: "object",
		properties: { value: { type: "string" } },
		required: ["value"],
	});
	const second = compileCached({
		required: ["value"],
		properties: { value: { type: "string" } },
		type: "object",
	});

	assert.equal(second, first);
	assert.equal(compileCount, 1);
	assert.equal(first({ value: "ok" }), true);
});

test("concurrent compilers and the default Ajv keep separate validator caches", async () => {
	const compile = createCompileCached(new Ajv());
	const schema = { $id: "urn:example:choice", type: "string" };
	const native = compile(schema);
	const registries = new Map<object, Ajv>();
	const host =
		(expected: string) =>
		(input, { scope }) => {
			if (!registries.has(scope)) registries.set(scope, new Ajv());
			return registries.get(scope).compile({ ...input, const: expected });
		};
	const left = host("left");
	const right = host("right");
	const [a, b] = await Promise.all(
		[left, right].map((compiler) =>
			withSchemaCompiler(compiler, async () => {
				await Promise.resolve();
				return compile(schema);
			}),
		),
	);
	withSchemaCompiler(left, () => compile({ type: "string", minLength: 1 }));
	assert.equal(registries.size, 2);
	assert.equal(a("left"), true);
	assert.equal(a("right"), false);
	assert.equal(b("right"), true);
	assert.equal(b("left"), false);
	assert.equal(
		withSchemaCompiler(left, () => compile({ ...schema })),
		a,
	);
	assert.equal(compile(schema), native);
	assert.equal(native("other"), true);
});

test("a failed nested compilation restores its caller and leaves the cache empty", () => {
	const compile = createCompileCached(new Ajv());
	const schema = { type: "number" };
	let attempts = 0;
	const inner = () => {
		if (++attempts === 1) throw new Error("invalid schema");
		return () => true;
	};
	withSchemaCompiler(
		() => () => false,
		() => {
			const outer = compile(schema);
			assert.throws(() => withSchemaCompiler(inner, () => compile(schema)), /invalid schema/);
			assert.equal(compile(schema), outer);
			assert.equal(withSchemaCompiler(inner, () => compile(schema))(1), true);
			assert.equal(outer(1), false);
		},
	);
	assert.equal(attempts, 2);
	assert.equal(compile(schema)(1), true);
});

test("async compilers and validators fail synchronously without leaking rejections", () => {
	const compile = createCompileCached(new Ajv());
	const run = (compiler: () => unknown) =>
		Reflect.apply(withSchemaCompiler, null, [compiler, () => compile({})(1)]);
	const reject = async () => {
		throw new Error("async failure");
	};
	assert.throws(() => run(reject), /Expected a schema validator/);
	assert.throws(() => run(() => reject), /must return a boolean/);
	assert.throws(() => run(() => async () => false), /must return a boolean/);
});
