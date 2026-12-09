import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createDefaultRegistry } from "../src/commands/registry.js";

async function gatewayFixture(t: any, handler: http.RequestListener) {
	const server = http.createServer(handler);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	return `http://127.0.0.1:${address.port}`;
}

async function invoke(env: Record<string, string | undefined>, args = {}, extraContext = {}) {
	const registry = createDefaultRegistry();
	const command = registry.get("llm.invoke");
	assert.ok(command);
	const result = await command.run({
		input: (async function* () {})(),
		args: { _: [], provider: "openclaw", prompt: "Offline test", "disable-cache": true, ...args },
		ctx: { env, registry, ...extraContext },
	} as any);
	const items = [];
	for await (const item of result.output!) items.push(item);
	return items;
}

test("gateway migration preserves host-supplied authentication and legacy aliases", async (t) => {
	const requests: { path: string | undefined; token: string | undefined; body: any }[] = [];
	const url = await gatewayFixture(t, (req, res) => {
		let body = "";
		req.setEncoding("utf8");
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			requests.push({ path: req.url, token: req.headers.authorization, body: JSON.parse(body) });
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ ok: true, result: { details: { json: { offline: true } } } }));
		});
	});
	const cases = [
		{
			env: { OPENCLAW_URL: url, OPENCLAW_TOKEN: "fixture-current" },
			args: {},
			token: "fixture-current",
		},
		{ env: { CLAWD_URL: url, CLAWD_TOKEN: "fixture-legacy" }, args: {}, token: "fixture-legacy" },
		{
			env: { OPENCLAW_URL: url, OPENCLAW_TOKEN: "fixture-env" },
			args: { token: "fixture-override" },
			token: "fixture-override",
		},
		{ env: { OPENCLAW_URL: url }, args: {}, token: undefined },
	];
	for (const entry of cases) {
		const [item] = await invoke(entry.env, entry.args);
		const request = requests.at(-1)!;
		assert.equal(request.path, "/tools/invoke");
		assert.equal(request.token, entry.token ? `Bearer ${entry.token}` : undefined);
		assert.equal(request.body.tool, "llm-task");
		assert.equal(request.body.action, "invoke");
		assert.deepEqual(item.output.data, { offline: true });
		assert.equal(item.usage, null, "missing gateway usage must remain unknown");
	}
	assert.equal(requests.length, cases.length);
});

for (const code of [401, 403]) {
	test(`gateway ${code} fails without schema retries or adapter fallback`, async (t) => {
		let calls = 0;
		let fallbackCalls = 0;
		const url = await gatewayFixture(t, (req, res) => {
			calls++;
			req.resume();
			res.writeHead(code, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: false, error: { message: "Denied" } }));
		});
		await assert.rejects(
			invoke(
				{ OPENCLAW_URL: url, LOBSTER_PI_LLM_ADAPTER_URL: url, LOBSTER_LLM_ADAPTER_URL: url },
				{ "max-validation-retries": 3, "output-schema": '{"type":"object"}' },
				{
					llmAdapters: {
						pi: async () => {
							fallbackCalls++;
							throw new Error("Unexpected fallback");
						},
					},
				},
			),
			new RegExp(String(code)),
		);
		assert.equal(calls, 1);
		assert.equal(fallbackCalls, 0);
	});
}

test("hosts can inject an offline OpenClaw adapter without gateway configuration", async () => {
	let calls = 0;
	const [item] = await invoke(
		{},
		{},
		{
			llmAdapters: {
				openclaw: async ({ payload }: any) => {
					calls++;
					assert.equal(payload.prompt, "Offline test");
					return { ok: true, result: { output: { data: { offline: true } } } };
				},
			},
		},
	);
	assert.equal(calls, 1);
	assert.deepEqual(item.output.data, { offline: true });
});
