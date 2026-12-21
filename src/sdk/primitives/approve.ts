import { streamOf } from "../../streams.js";

export function approve(options: { prompt?: string; preview?: boolean } = {}) {
	const prompt = options.prompt ?? "Approve?";
	const preview = options.preview !== false;

	return {
		type: "approve",
		prompt,

		async run({ input, ctx: _ctx }) {
			const items = [];
			for await (const item of input) {
				items.push(item);
			}

			return {
				halt: true,
				output: streamOf([
					{
						type: "approval_request",
						prompt,
						items: preview ? items : [],
						itemCount: items.length,
					},
				]),
			};
		},
	};
}
