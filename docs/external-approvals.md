# External approval ownership

For [#230](https://github.com/openclaw/lobster/issues/230), external approver
integration belongs in the trusted host (for example OpenClaw's Lobster tool
integration). Lobster owns execution and continuation state; the host owns user
authentication, approval policy, and the external inbox. No `approvalProvider`
option or provider API is added to the engine or SDK by this decision.

`required_approver`, `require_different_approver`, and
`LOBSTER_APPROVAL_APPROVED_BY` compare host-supplied identity strings. They do
not authenticate a person or independently prove consent. An external provider
cannot add a security boundary if the requesting agent can replace the provider,
read the continuation credentials, or call another resume path.

## Trusted checkpoint record

The host must keep resume tokens, short approval IDs, persisted continuation
state, and provider credentials outside the requesting agent's access. Return a
host-owned opaque request ID and a safe preview to the agent, not a raw Lobster
continuation. Protect every route that can resume the run, including CLI, core,
and SDK entry points. An agent with unrestricted shell access under the same
OS identity as the host's state store is outside this threat model; an API hook
alone cannot isolate those credentials.

Create a durable host record for each `needs_approval` result. Bind its opaque
ID and external provider reference to the exact continuation, host run ID,
checkpoint generation, workflow revision, execution inputs, approval scope and
preview, initiator, eligible approvers, and policy version. Use host-controlled
values, not values copied from an agent's claimed identity. Freeze the workflow
and relevant execution inputs for the continuation, or invalidate its approval
when they change. Do not authorize a different checkpoint because its prompt or
short ID happens to match. A later gate receives a fresh record and approval.

The host authenticates the provider response (or queries it with host-owned
credentials), verifies issuer, reference, decision, eligible approver, and any
expiry/revocation, and matches that decision to the current record. An opaque
reference or webhook body by itself is not proof of approval.

## Decision and resume lifecycle

| Trusted result | Host action |
| --- | --- |
| Pending | Keep the checkpoint suspended. Return a pending status with the host request ID; never resume with `approved: true`. |
| Approved | Recheck policy and record currency, atomically claim this checkpoint, then resume once with the host's stored continuation. |
| Rejected | Atomically transition the exact current pending record to terminal rejection before cancelling with `approved: false`, if appropriate. Never reuse an earlier approval. |
| Provider error, invalid identity/binding, expired or revoked decision | Fail closed. Keep the gate suspended or retire it according to host policy. |
| Duplicate or stale delivery | Return the recorded state; do not dispatch the continuation again. |

Serialize approval, rejection, cancellation, and retirement through the same
host-owned checkpoint record. Every dispatch must conditionally claim its exact
current generation and pending state; hold exclusive dispatch ownership until
the runtime call completes. A retired handler must not cancel or approve the
checkpoint. Core cancellation (`cancel: true` or `approved: false`) can delete
saved state without consulting `ctx.assertInvocationCurrent`, so the host must
enforce this rule itself before cancellation. Do not reassign a continuation
while a prior runtime call may still be using or deleting it.

For core integrations, pass `ctx.assertInvocationCurrent` to both
`runToolRequest()` and `resumeToolRequest()`. It must synchronously throw if the
host retires the claimed invocation. Also pass an `AbortSignal` to cancel work
already running. The authority callback checks invocation currency, not human
identity or provider status: authenticate and bind the approval before calling
resume. Custom commands and adapters must honor this callback after awaited
preparation and before effects. The SDK does not expose this authority callback;
its host must enforce authorization around its own resume entry point.

After a timeout, process crash, or ambiguous dispatch, reconcile the recorded
invocation and its effects before any retry. Lobster can restore a checkpoint
when retirement occurs before unsafe dispatch, but consumes it once an unsafe
command is entered. Do not treat a failed response as evidence that no effect
occurred. If a resume returns a new approval gate, register a new checkpoint;
never carry the previous decision forward.

## Host implementation acceptance criteria

A host implementation should prove approved, rejected, pending, and provider
failure behavior with synthetic decisions. It must also test wrong run or
checkpoint, changed inputs, wrong approver, forged provider response, expired
approval, duplicate delivery, concurrent resume, revoked invocation, and crash
recovery. In every non-approved case, protected effects must remain unexecuted.
Test attempted bypass through all exposed continuation routes and verify that
agent-visible output and logs contain no continuation or provider credentials.

These are requirements for a future host integration, not claims that Lobster
ships an external inbox or that an existing host already meets them. A concrete
engine limitation discovered while implementing this contract can be proposed
separately with a failing integration test and the same trust boundary.
