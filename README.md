# Lobster

![Lobster banner](docs/assets/readme-banner.jpg)

Lobster runs JSON pipelines and workflow files locally. A workflow can pause for approval or structured input, then resume with the host's response. OpenClaw handles authentication and user interaction.

## Quick start

Use Node.js 22 or newer and the pnpm version pinned in `package.json`. From a checkout, build the CLI and try a pipeline that keeps the numbers 2 and 3.

```bash
pnpm install --frozen-lockfile
pnpm build
node bin/lobster.js --help
node bin/lobster.js doctor
node bin/lobster.js "exec --json --shell 'echo [1,2,3]' | map --wrap n | where 'n>=2' | json"
```

The CLI uses compiled files in `dist/`. Rebuild after changing source files. The examples below use `lobster` for an installed CLI. In a checkout, use `node bin/lobster.js` instead.

Use `lobster run --mode tool` for a single JSON response. The default mode is `human`. Invalid modes and invalid workflow paths exit with code 2. Every `--file` needs a nonblank path, even if repeated. A separate value that starts with `--` is read as the next flag, so pass such a file as `--file=--report.lobster` or `--file ./--report.lobster`. Pass paths with spaces via `--file`. Lobster treats a single positional argument without whitespace as a workflow path if it contains a path separator or ends in `.lobster`, `.yaml`, `.yml` or `.json`.

## Process output limits

Captured process stdout and stderr remain unlimited by default. Set
`LOBSTER_MAX_OUTPUT_BYTES` to a positive integer to opt into a byte limit **per
stream, per process**. Unset or empty means unlimited; zero, negative, fractional,
and non-numeric values are rejected before a process starts. This applies to
CLI `exec`, workflow shell steps, SDK `exec` (including shell mode), GitHub recipes, and Gog
commands. The existing `openclaw.agent` 10 MiB limit remains in place; an opted-in
limit can lower it.

```bash
LOBSTER_MAX_OUTPUT_BYTES=1048576 lobster run --mode tool 'exec my-command'
```

Use workflow or step `env` to scope the limit:

```yaml
steps:
  - id: bounded
    env:
      LOBSTER_MAX_OUTPUT_BYTES: "1048576"
    run: my-command
```

SDK callers set the same variable in `new Lobster({ env: { ...process.env,
LOBSTER_MAX_OUTPUT_BYTES: "1048576" } })`. Values exactly at the limit succeed;
overflow terminates the process tree and returns an error without partial
output. POSIX capped calls own a process group so background producers cannot
keep pipes open after overflow. Calls without an AbortSignal relay terminal
interrupts to that group and retain the host's existing signal handlers or
conventional interrupt exit status.

## Commands

- `exec`: run OS commands
- `exec --json <command...>`: parse subprocess stdout as JSON before the next stage
- `exec --stdin raw|json|jsonl`: feed pipeline input into subprocess stdin
- `exec git log --oneline`: options after the command are passed to it. `--json`, `--stdin` and `--shell` still belong to `exec`, and options after a quoted shell line such as `exec 'git log -1'` are ignored.
- `exec -- gh pr list --json number`: everything after `--` belongs to the command, including `--json` and a command path that contains spaces. On the command line, quote the pipeline: `lobster run 'exec -- node --help'`. With a nonempty `--shell`, only the shell line runs; `exec --shell '' -- <command...>` runs the command.
- Explicit quoted empty arguments are retained by both pipeline `exec` and SDK `exec`. Invocation shims preserve argument punctuation without shell expansion.
- `where`, `pick`, `head`: data shaping
- `head --n N` stops reading upstream as soon as N items have been yielded; `--n 0` does not read upstream input.
- Value options (`head --n`, `groupBy`/`sort`/`dedupe --key`, `map --wrap`/`--unwrap`) given no value or an empty one, for example from an unset workflow arg, fail with `<command> --<option> requires a value` instead of changing the result.
- `pick` and `map` preserve field names such as `__proto__` as ordinary own data fields.
- `json`, `table`: renderers
- `approve`: approval gate (TTY prompt or `--emit` for OpenClaw integration)
- `state.set <key>` saves a JSON value and `state.get <key>` reads it. A missing key returns `null`. If a saved value or resume checkpoint contains invalid JSON, `state.get` or `lobster resume` reports the file path and parser error.

In top-level `--mode tool` pipelines (including resumes and the core tool API), `json` and `table` preserve typed items in the single JSON envelope instead of writing terminal output. Human-mode rendering and rendered output captured within workflow-file steps remain unchanged.

### Explicit targets and filters

Omit an optional selector to use its default. A bare, empty or whitespace-only value for a file, state key, Gmail query, result limit, workflow name, agent, session, model, provider or tool target fails before dispatch. This applies to every occurrence, including aliases. The GitHub monitor requires a nonblank repository and PR, and a nonblank key if supplied.

The Gmail stages use the account configured in `gog`. They reject `--account` because they cannot forward an account override. Use `gog.gmail.send --dry-run` without a value to preview drafts. An explicitly blank dry-run value is an error.

Run `lobster help <command>` for pipeline command help. The standalone `openclaw.invoke` and `clawd.invoke` executables also accept `--help` without a gateway.

## SDK cancellation

Pass an `AbortSignal` to `new Lobster({ signal })` to cancel SDK `exec()` stages,
including `exec(command, { shell: true })`. The signal is retained by `clone()`
and forwarded when a pipeline resumes. Aborting terminates the running child
process tree before `run()` or `resume()` returns an error result containing the
abort reason. A signal that is already aborted prevents the command from starting.

```js
import { Lobster, exec } from '@clawdbot/lobster';

const controller = new AbortController();
const pending = new Lobster({ signal: controller.signal })
  .pipe(exec('node long-task.js', { json: false }))
  .run();
// When the host needs to stop the command:
controller.abort(new Error('Host cancelled the command'));
const result = await pending;
```

Custom stages receive the signal as `ctx.signal` and must cooperate with it to
cancel their own work.

## Host invocation authority

Hosts using the core `runToolRequest()` and `resumeToolRequest()` APIs can pass
`ctx.assertInvocationCurrent`, a synchronous callback that throws when the host
has retired an invocation. Lobster rechecks it before built-in process, network,
and state effects, including after asynchronous resume preparation. Keep passing
an `AbortSignal` to cancel work that has already started.

A retired resume restores its caller-owned checkpoint when no unsafe dispatch
has started. Once an unsafe pipeline command has been entered, the approval stays
consumed even if a later authority check prevents the effect. This conservative
boundary prevents replaying work that may already have happened. Custom commands
and injected adapters must check the callback themselves after awaited preparation
and before their own effects. The SDK does not expose this host-authority contract;
CLI behavior is unchanged when no callback is supplied.

## Validate dynamic schemas in an embedded host

When your runtime disables code generation from strings, pass your own JSON
Schema compiler to `withSchemaCompiler` from `@clawdbot/lobster/core`. Wrap
both the initial request and each resume.

```js
import { runToolRequest, resumeToolRequest, withSchemaCompiler } from "@clawdbot/lobster/core";

const run = (params) => withSchemaCompiler(compile, () => runToolRequest(params));
const resume = (params) => withSchemaCompiler(compile, () => resumeToolRequest(params));
```

Your `compile(schema, { scope, allErrors, addUsedSchema })` function must throw
on invalid schemas and return a synchronous validator. The validator returns
a boolean and reports failures in `validator.errors` as entries with
`instancePath` and `message`. Clear those errors on success.

Lobster reuses validators for the same compiler and equivalent schema within
each validation scope. Use the opaque `scope` object to separate schema
registries. LLM output validation collects all errors and can reuse registered
schema IDs. Input validation reports the first error and allows repeated IDs.
Use a separate compiler function for each independent registry or policy.

For LLM requests with an output schema, a host compiler can resolve the same
schema reference differently from Ajv. Lobster saves host results separately
from native results, under `llm-host/` in the state directory and with a
`host-` prefix on cache keys. It checks host results first, then native
results, validating each match with the current host compiler before replay.
Use `--schema-version` to distinguish policies that accept the same values.

Without a host compiler, Lobster replays native results without compiling
and uses Ajv for new output. Requests without an output schema keep their
usual storage and replay behavior.

## Monitor a GitHub pull request

The built-in monitor calls `gh`, saves the PR snapshot and returns a notification when it changes. An unchanged snapshot returns a suppression marker.

```bash
lobster run --mode tool "workflows.run --name github.pr.monitor.notify --args-json '{\"repo\":\"openclaw/lobster\",\"pr\":167}'"
```

The SDK GitHub recipes accept an `AbortSignal` in both
`prMonitor({ repo, pr, signal })` and `prMonitorNotify({ repo, pr, signal })`.
Aborting stops the running GitHub CLI child before the recipe returns an error
result containing the abort reason. A cancelled fetch does not update the saved
PR snapshot or emit a notification.

For a manually composed pipeline, pass the signal to
`new Lobster({ signal }).pipe(ghPrView({ repo, pr }))`.

## Workflow files

Relative `template --file` paths resolve against the step or run working directory, matching `exec`. Absolute paths are used unchanged.

Lobster workflow files are meant to read like small scripts:

- `run:` or `command:` for deterministic shell/CLI steps
- `pipeline:` for native Lobster stages like `llm.invoke`
- `approval:` for hard workflow gates between steps
- `stdin: $step.stdout` or `stdin: $step.json` to pass data forward

```
lobster run path/to/workflow.lobster
lobster run --file path/to/workflow.lobster --args-json '{"tag":"family"}'
```

`--args-json` must be a JSON object. Anything else (an array, a string, `null`, an empty value) is an input error (exit code 2, `parse_error` in tool mode) and no step runs.

Example file:

```yaml
name: jacket-advice
args:
  location:
    default: Phoenix
steps:
  - id: fetch
    run: weather --json "$LOBSTER_ARG_LOCATION"

  - id: confirm
    approval: Want jacket advice from the LLM?
    stdin: $fetch.json

  - id: advice
    pipeline: >
      llm.invoke --prompt "Given this weather data, should I wear a jacket?
      Be concise and return JSON."
    stdin: $fetch.json
    when: $confirm.approved
```

Notes:

- `run:` and `command:` are equivalent; `run:` is the preferred spelling for new files.
- `pipeline:` shares the same args/env/results model as shell steps, so later steps can still reference `$step.stdout` or `$step.json`.
- If you need a human checkpoint before an LLM call, use a dedicated `approval:` step in the workflow file rather than `approve` inside the nested pipeline.
- `cwd`, `env`, `stdin`, `when`, and `condition` work for both shell and pipeline steps.
- Use `retry`, `timeout_ms`, and `on_error` per step to control transient-failure behavior and recovery.
- On `for_each`, these policies cover the entire loop: each attempt gets one timeout budget (including batch pauses), and retry restarts at the first item. Previously completed children may run again, so only enable loop retries for work that is safe to repeat. A `cost_limit` stop or an attempted OpenClaw dispatch prevents retries; paid LLM usage is checked even when a later pipeline command fails. `on_error: continue` records `$loop.error` and proceeds to the next workflow step; `skip_rest` skips the remaining workflow steps.
- Approval steps can optionally enforce identity constraints:
  - `approval.required_approver` (or `requiredApprover`) requires an exact approver id.
  - `approval.require_different_approver` (or `requireDifferentApprover`) requires approver id to differ from initiator.
  - `approval.initiated_by` (or `initiatedBy`) sets the initiator id for comparison.
  - `LOBSTER_APPROVAL_INITIATED_BY` can provide a default initiator id at run time.
  - `LOBSTER_APPROVAL_APPROVED_BY` is used at resume/approval time for identity checks.

These identities are supplied by the host; comparison does not authenticate an
approver. External approval services belong in the trusted host, which must keep
continuation credentials private and bind each verified decision to one current
checkpoint. See the [external approval contract](docs/external-approvals.md) for
ownership, failure handling, and host acceptance criteria.

### Retries after OpenClaw dispatch

`openclaw.invoke` (including `clawd.invoke`) and `openclaw.agent` suppress automatic workflow-step retries once dispatch is attempted. This applies to timeouts, HTTP or process failures, and errors in later commands of the same pipeline step, even when `retry.max` is greater than one. A failed local request cannot establish whether a remote action already completed. Read-only and dry-run requests use the same conservative rule: Lobster does not know the remote tool’s retry guarantees, and the [OpenClaw gateway currently ignores `dryRun`](https://docs.openclaw.ai/gateway/tools-invoke-http-api#request-body). The flag does not prevent tool execution. Check the remote outcome before manually running the step again. `llm.invoke` retains its existing retry policy.

### Command-level input requests

For interactive prompts, enter one reply per line. Structured input uses JSON. Lobster keeps any following lines for the next prompt and accepts UTF-8 text even when a character spans two reads.

Pipeline commands can call `ctx.requestInput({ prompt, responseSchema, defaults, subject, suspendedState })` to pause in tool mode, workflows, or the SDK and resume the same command after a structured response. CLI/tool resume tokens store only a state key; the persisted state validates the suspended request metadata before returning the submitted response to the command. SDK same-command resumes store the command frame in the configured SDK state directory.

Commands are re-run on resume, so they must be idempotent until `requestInput` returns. Array-backed command input is snapshotted with bounds for replay; lazy stream input is not buffered and requires a compact JSON `suspendedState` supplied by the command. On resume, call `ctx.requestInput.getSuspendedState()` before reading lazy input to restore that command-owned continuation state.

## Visualizing workflows

Use `lobster graph` to inspect the top-level steps and their dependencies before execution. Omit `--format` for Mermaid. If you supply the flag, it requires `mermaid`, `dot`, or `ascii`. An empty or missing value exits with code 2 and prints no graph.

```bash
lobster graph --help
lobster graph --file path/to/workflow.lobster
lobster graph --file path/to/workflow.lobster --format mermaid
lobster graph --file path/to/workflow.lobster --format dot
lobster graph --file path/to/workflow.lobster --format ascii
lobster graph --file path/to/workflow.lobster --args-json '{"location":"Seattle"}'
```

What gets visualized:

- each workflow step as a node (`run`, `pipeline`, `approval`, etc.)
- data-flow edges from `stdin: $step.stdout` / `$step.json` references
- conditional dependencies from `when:` / `condition:` expressions
- approval gates as diamond-shaped nodes in `mermaid` and `dot` output

Format notes:

- `mermaid` (default): emits `flowchart TD` text for GitHub/Markdown rendering
- `dot`: emits Graphviz DOT syntax
- `ascii`: emits a terminal-friendly node/edge list

## Calling LLMs from workflows

Use `llm.invoke` from a native `pipeline:` step for model-backed work:

```bash
llm.invoke --prompt 'Summarize this diff'
llm.invoke --provider openclaw --prompt 'Summarize this diff'
llm.invoke --provider pi --prompt 'Summarize this diff'
```

Provider resolution order:

- `--provider`
- `LOBSTER_LLM_PROVIDER`
- auto-detect from environment

Built-in providers today:

- `openclaw` via `OPENCLAW_URL` / `OPENCLAW_TOKEN`
- `pi` via `LOBSTER_PI_LLM_ADAPTER_URL` (typically supplied by the Pi extension)
- `http` via `LOBSTER_LLM_ADAPTER_URL`

All current providers remain supported during the staged gateway migration.
See the [inference migration contract](docs/inference-migration.md) for host
authentication, offline development, usage prerequisites, and the compatibility
window before any adapter retirement.

The OpenClaw adapter calls the gateway's `llm-task` tool: artifacts become `input`, and `--max-output-tokens` becomes `maxTokens`. It reads JSON from the tool's `details.json` result. `--output-schema` is included in the model prompt and validated locally so `--max-validation-retries` still controls retries, including validation feedback. Gateway failures are surfaced without a validation retry. The tool currently does not return token usage, so this adapter cannot estimate spend or enforce token-based cost limits for these calls.

A host embedding Lobster can supply its own adapters through `ctx.llmAdapters`. Step `timeout_ms` and workflow cancellation reach an adapter as `ctx.signal`: Lobster stops waiting as soon as that signal aborts, so the step fails or retries on time either way, but it cannot cancel work an adapter has already started. An injected adapter should observe `ctx.signal` and abort its own request — otherwise a timed-out step can leave a model call running, and billed, in the background.

Workflow `_meta.cost` and `cost_limit` use a static pricing table plus optional overrides from `LOBSTER_LLM_PRICING_JSON`, for example `{"my-model":{"input":1.0,"output":2.0}}` in USD per million tokens. Unknown or missing model IDs still record token counts with zero estimated cost, but Lobster warns on stderr so stale or missing pricing does not fail silently.

Lobster counts a model call once, even when later steps replay the answer through a renderer, projection, run state, nested workflow or resume. A pause preserves recorded spend, so `_meta.cost` and `cost_limit` cover the whole run. External processes lose that history. For example, `exec --stdin json --json ...` can return a new usage record or a copy of one. Lobster counts either as a call.

`llm_task.invoke` remains available as a backward-compatible alias for the OpenClaw provider.

### Calling configured OpenClaw agents

Use `openclaw.agent` when a workflow needs a configured OpenClaw agent rather than a direct model call:

```bash
openclaw.agent --agent ops --prompt 'Summarize these logs'
openclaw.agent --agent ops --session-key incident-42 --model openai/gpt-5.4 --prompt 'Continue the investigation'
```

The command delegates agent identity, model defaults and overrides, sessions, authentication, and execution to the installed `openclaw agent` CLI. It accepts `--agent`, `--session-key`, `--session-id`, `--model`, `--thinking`, `--timeout`, and `--local`, and returns OpenClaw's structured `--json` response. Pipeline input is appended to the prompt as labeled JSONL.

Use `--session-key-template` to derive a session key from the **first typed pipeline input item** with the same paths and filters as `template`:

```yaml
- id: agent_execute
  pipeline: >
    openclaw.agent --agent developer
    --session-key-template "jira-{{key | lower}}-{{timestamp}}"
    --prompt "Execute this task"
  stdin: $pick_top.json
```

For `{"key":"OP-135","timestamp":1790872794}`, this selects `jira-op-135-1790872794`. All input items are still appended to the agent message. Use a `.json` step reference or `exec --json` to supply structured input; JSON text in `.stdout` is not parsed again. Literal `--session-key` behavior is unchanged.

Templates require input and non-empty substituted values; use an explicit `default` filter when a field is optional. An empty final key fails before dispatch. Do not combine `--session-key-template` with `--session-key` or `--session-id`; `--agent` may still select the configured agent. The programmatic alias is `sessionKeyTemplate`.

### `pipeline:` vs `run:` for LLM calls

- Use `pipeline:` for `openclaw.agent`, `llm.invoke`, and `llm_task.invoke` (they are Lobster pipeline stages, not shell executables).
- Use `run:` only for real binaries in your shell (for example `openclaw.invoke`).

Example (`stdin` from a prior step is passed to the LLM as artifacts):

```yaml
steps:
  - id: make_words
    run: echo "One two three four five six"

  - id: count_words
    pipeline: llm_task.invoke --prompt "How many words have been pasted below?"
    stdin: $make_words.stdout
```

## Calling OpenClaw tools from workflows

Shell `run:` steps execute in your system shell, so OpenClaw tool calls there must be real executables.

Installing Lobster also installs `openclaw.invoke` and its alias `clawd.invoke`. Both forward arguments to the corresponding pipeline command.

### Example: invoke llm-task

Prereqs:

- `OPENCLAW_URL` points at a running OpenClaw gateway
- optionally `OPENCLAW_TOKEN` if auth is enabled

```bash
export OPENCLAW_URL=http://127.0.0.1:18789
# export OPENCLAW_TOKEN=...
```

In a workflow:

```yaml
name: hello-world
steps:
  - id: greeting
    run: >
      openclaw.invoke --tool llm-task --action invoke --args-json '{"prompt":"Hello"}'
```

### Passing data between steps (no temp files)

Use `stdin: $stepId.stdout` to pipe output from one step into the next.

## Args and shell-safety

`${arg}` substitution is a raw string replace into the shell command text.

For anything that may contain quotes, `$`, backticks, or newlines, prefer env vars:

- every resolved workflow arg is exposed as `LOBSTER_ARG_<NAME>` (uppercased, non-alnum → `_`)
- the full args object is also available as `LOBSTER_ARGS_JSON`

Example:

```yaml
args:
  text:
    default: ""
steps:
  - id: safe
    command: |
      jq -n --arg text "$LOBSTER_ARG_TEXT" '{"result": $text}'
```

Values in an `env:` block are not shell-expanded, so `TEXT: "$LOBSTER_ARG_TEXT"`
sets `TEXT` to that literal string. To pass an arg under another name, use
`TEXT: "${text}"`; env values never go through the shell, so this stays safe.

## HTTP response limits

HTTP response bodies remain unlimited by default. Set
`LOBSTER_MAX_HTTP_RESPONSE_BYTES` to a positive integer to opt into a per-response
byte limit for `openclaw.invoke`/`clawd.invoke` and the built-in OpenClaw, HTTP,
and Pi `llm.invoke` adapters. Unset or empty means unlimited; invalid or non-positive
values fail before dispatch. Host-injected adapters own their transport limits.

```bash
LOBSTER_MAX_HTTP_RESPONSE_BYTES=1048576 lobster run --mode tool 'openclaw.invoke --tool example --action read'
```

Workflow and step `env` can set the same variable. SDK integrations pass it in
their environment (`new Lobster({ env: { ...process.env,
LOBSTER_MAX_HTTP_RESPONSE_BYTES: "1048576" } })` or the tool-runtime context).
Responses exactly at the limit succeed. Oversized declared or streamed bodies
are cancelled and rejected before JSON parsing; no partial response is returned.
The limit counts bytes read from the response stream, including decompressed
content. A declared Content-Length over the limit is also rejected immediately.
Tool dispatch remains non-retryable after an overflow, as with other
post-dispatch errors; `llm.invoke` retains its existing retry policy.

## Development

The source is one TypeScript package. `src/core` contains the embeddable tool API, cost tracking, and LLM accounting; `src/sdk` provides pipeline composition; `src/commands` holds the command registry and standard library. Workflow loading, expressions, dry-run rendering, and execution live under `src/workflows`. `src/state` owns atomic file persistence, locks, and resume capabilities. GitHub SDK recipes and built-in workflows share transport and snapshot helpers.

Run `pnpm test`, `pnpm typecheck`, and `pnpm lint` before requesting review. If you cannot execute the candidate locally, you may open a draft PR for first validation with the existing Node.js 22/24 CI. Clearly disclose unrun checks, keep maintainer edits enabled, and resolve CI failures before marking it ready for review. This validation route does not imply acceptance of the proposed design. Tests compile into `dist/test` and use Node's test runner; platform-specific process tests run only where their OS primitives exist. Dependencies observe the two-day release-age policy in `pnpm-workspace.yaml`.

To validate release packaging from the current `main` without publishing, run `gh workflow run lobster-npm-release.yml --ref main -f tag=v$(node -p "require('./package.json').version") -F dry_run=true`. This builds the selected commit and skips publishing, promotion, and uploading a promotable artifact. The existing `preflight_only` mode still builds the requested release tag for later promotion.
