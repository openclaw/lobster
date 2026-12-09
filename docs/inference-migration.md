# Inference migration contract

Issue [#135](https://github.com/openclaw/lobster/issues/135) tracks a staged move
to OpenClaw-owned inference. This first stage records and tests the replacement
boundary. OpenClaw, Pi, HTTP, and injected adapters remain supported; provider
selection, configuration names, caching, and saved continuations are unchanged.

## Gateway authentication and local development

The host supplies `OPENCLAW_URL` and, when the gateway requires authentication,
`OPENCLAW_TOKEN`. The existing `CLAWD_URL` / `CLAWD_TOKEN` aliases and explicit
`--token` override remain supported. Lobster sends the selected token as a Bearer
header to `/tools/invoke`; it does not discover credentials or own sign-in.
Use a trusted gateway endpoint and HTTPS outside a trusted local connection.
Hosts should inject the environment rather than put credentials in workflow
files or command-line arguments. A rejected gateway request fails the invocation;
it never falls back to another adapter or retries as an output-schema failure.

Select `--provider openclaw` explicitly when trying the migration. Existing
auto-detection still prefers a sole injected adapter, then a configured Pi
bridge, then OpenClaw, then HTTP. Setting a gateway URL alone does not override
an existing Pi configuration.

For local development, point `OPENCLAW_URL` at a development gateway with the
`llm-task` tool enabled. Protocol tests instead use an ephemeral loopback HTTP
server: accept `POST /tools/invoke` with `tool: "llm-task"`, `action: "invoke"`,
and `args`, and return `{ "ok": true, "result": { "details": { "json": {} } } }`.
This fixture tests transport and translation without paid inference. Hosts may
also inject `ctx.llmAdapters.openclaw` through the core API for offline tests;
that adapter returns the existing Lobster `{ ok, result: { output } }` envelope,
not the gateway envelope. Neither fake establishes live gateway compatibility.

## Usage and cost prerequisite

The current gateway `llm-task` result does not report token usage. Lobster returns
`usage: null`; a zero cost estimate is not evidence that the call was free, and
`cost_limit` cannot bound this spend. Keep using a supported usage-reporting
adapter when that bound is required.

Before deprecation, agree and test a gateway response contract for resolved model,
input/output tokens, and all billable attempts (including validation retries and
calls that fail after billing). It must distinguish unknown usage from zero,
preserve spend across workflow suspension, avoid billing cached/replayed output
again, and enforce the workflow limit before another billable call. Gateway-owned
pricing/caching and Lobster's workflow accounting must have one documented owner
for each charge. Do not infer usage from output text or silently treat missing
usage as a reliable zero.

## Compatibility window and remaining stages

1. **Current stage:** document authentication, provide offline protocol tests,
   and preserve all existing adapter configurations.
2. **Replacement readiness:** implement the agreed usage contract, prove a real
   authenticated development gateway end to end, and publish migration examples
   covering Pi, HTTP, and embedded hosts. This work remains tracked by #135.
3. **Deprecation:** only after replacement readiness, announce removal in a stable
   release with explicit configuration mappings and a dated migration notice.
   Keep the old paths supported for at least two subsequent stable releases and
   60 days after that notice, whichever is later. Prereleases do not count.
4. **Removal:** a separate reviewed breaking change after that window and proof
   that gateway inference preserves the documented cancellation, retry, resume,
   and cost-limit behavior. No removal date is set by this first stage.

Do not add new vendor adapters to the engine during the migration. This contract
does not claim that the gateway-only migration is complete.
