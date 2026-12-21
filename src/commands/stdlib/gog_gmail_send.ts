import { streamOf } from "../../streams.js";
import { runGog } from "./gog.js";

type Draft = {
	to: string;
	subject: string;
	body: string;
};

function parseDraft(item: Partial<Draft>): Draft {
	if (!item || typeof item !== "object") {
		throw new Error("gog.gmail.send expects draft objects");
	}
	const to = String(item.to ?? "").trim();
	const subject = String(item.subject ?? "").trim();
	const body = String(item.body ?? "").trim();
	if (!to) throw new Error("gog.gmail.send draft missing to");
	return { to, subject, body };
}

export const gogGmailSendCommand = {
	name: "gog.gmail.send",
	meta: {
		description: "Send Gmail messages via gog",
		argsSchema: {
			type: "object",
			properties: {
				dryRun: { type: "boolean", description: "If true, do not send; echo drafts" },
				"dry-run": { type: "boolean", description: "Alias for dryRun" },
				_: { type: "array", items: { type: "string" } },
			},
			required: [],
		},
		sideEffects: ["sends_email"],
	},
	help() {
		return (
			`gog.gmail.send — send Gmail messages via gog\n\n` +
			`Usage:\n` +
			`  ... | approve --prompt 'Send replies?' | gog.gmail.send\n\n` +
			`Input:\n` +
			`  Stream of draft objects: { to, subject, body }\n\n` +
			`Notes:\n` +
			`  - Requires the gog CLI: https://github.com/steipete/gogcli\n` +
			`  - Set GOG_BIN to override the executable used (default: gog).\n`
		);
	},
	async run({ input, args, ctx }) {
		ctx.signal?.throwIfAborted();
		const dryRun = Boolean(args.dryRun ?? args["dry-run"] ?? false);
		const gogBinRaw = String(ctx.env.GOG_BIN ?? "gog");
		const results: unknown[] = [];

		for await (const item of input) {
			if (ctx.signal?.aborted) {
				if (results.length > 0) break;
				ctx.signal.throwIfAborted();
			}
			const draft = parseDraft(item);

			if (dryRun) {
				results.push({ ok: true, dryRun: true, ...draft });
				continue;
			}

			const argvBase = [
				"gmail",
				"send",
				"--to",
				draft.to,
				...(draft.subject ? ["--subject", draft.subject] : []),
				...(draft.body ? ["--body", draft.body] : []),
				"--json",
			];

			ctx.assertInvocationCurrent?.();
			ctx.onNonRetryableSideEffect?.();
			const res = await runGog(ctx, gogBinRaw, argvBase);
			if (res.code !== 0) {
				throw new Error(`gog.gmail.send failed (${res.code ?? "?"}): ${res.stderr.slice(0, 400)}`);
			}

			let parsed: any;
			try {
				parsed = res.stdout ? JSON.parse(res.stdout) : { ok: true };
			} catch (_err) {
				parsed = { ok: true, raw: res.stdout };
			}

			results.push(parsed);
			if (ctx.signal?.aborted) break;
		}

		return { output: streamOf(results) };
	},
};
