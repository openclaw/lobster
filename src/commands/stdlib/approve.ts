import { readLineFromStream } from "../../read_line.js";

function isInteractive(stdin) {
	return Boolean(stdin.isTTY);
}

export const approveCommand = {
	name: "approve",
	meta: {
		description: "Require confirmation to continue",
		argsSchema: {
			type: "object",
			properties: {
				prompt: { type: "string", description: "Approval prompt text", default: "Approve?" },
				emit: { type: "boolean", description: "Force emit approval request + halt" },
				"preview-from-stdin": {
					type: "boolean",
					description: "Add a JSON preview of the first input items to the approval request",
				},
				limit: { type: "number", description: "Max items in the preview", default: 5 },
				_: { type: "array", items: { type: "string" } },
			},
			required: [],
		},
		sideEffects: [],
		resumeSafeBeforeInput: true,
	},
	help() {
		return `approve — require confirmation to continue\n\nUsage:\n  ... | approve --prompt "Send these emails?"\n  ... | approve --emit --prompt "Send these emails?"\n  ... | approve --emit --preview-from-stdin --limit 5 --prompt "Proceed?"\n\nModes:\n  - Interactive (default): prompts on TTY and passes items through if approved.\n  - Emit (--emit): returns an approval request object and stops the pipeline.\n\nNotes:\n  - In tool mode (or non-interactive), this emits an approval request and halts.\n`;
	},
	async run({ input, args, ctx }) {
		const prompt = args.prompt ?? "Approve?";
		const previewFromStdin = Boolean(args.previewFromStdin ?? args["preview-from-stdin"]);
		const previewLimitRaw = args.limit ?? args.previewLimit ?? args["preview-limit"];
		const previewLimit = Number.isFinite(Number(previewLimitRaw)) ? Number(previewLimitRaw) : 5;

		const items = [];
		for await (const item of input) items.push(item);

		const emit = Boolean(args.emit) || ctx.mode === "tool" || !isInteractive(ctx.stdin);

		if (emit) {
			const preview = previewFromStdin
				? buildPreview(items.slice(0, Math.max(0, previewLimit)))
				: undefined;
			return {
				halt: true,
				output: (async function* () {
					yield {
						type: "approval_request",
						prompt,
						items,
						...(preview ? { preview } : null),
					};
				})(),
			};
		}

		ctx.stdout.write(`${prompt} [y/N] `);
		const answer = await readLineFromStream(ctx.stdin, {
			timeoutMs: parseApprovalTimeoutMs(ctx.env),
			signal: ctx.signal,
		});

		if (!/^y(es)?$/i.test(String(answer).trim())) {
			throw new Error("Not approved");
		}

		return { output: asStream(items) };
	},
};

function buildPreview(items) {
	if (!items.length) return "";
	if (items.every((item) => typeof item === "string")) {
		return items.join("\n");
	}
	return JSON.stringify(items, null, 2);
}

function parseApprovalTimeoutMs(env) {
	const raw = env?.LOBSTER_APPROVAL_INPUT_TIMEOUT_MS;
	const value = Number(raw);
	if (!Number.isFinite(value) || value <= 0) return 0;
	return Math.floor(value);
}

async function* asStream(items) {
	for (const item of items) yield item;
}
