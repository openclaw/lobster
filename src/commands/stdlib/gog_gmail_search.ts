import { drain, streamOf } from "../../streams.js";
import { runGog } from "./gog.js";

export const gogGmailSearchCommand = {
	name: "gog.gmail.search",
	meta: {
		description: "Fetch Gmail threads via gog (JSON)",
		argsSchema: {
			type: "object",
			properties: {
				query: { type: "string", description: "Gmail search query", default: "newer_than:1d" },
				max: { type: "number", description: "Max results", default: 20 },
				limit: { type: "number", description: "Alias for max" },
				_: { type: "array", items: { type: "string" } },
			},
			required: [],
		},
		sideEffects: ["reads_email"],
	},
	help() {
		return (
			`gog.gmail.search — fetch Gmail messages via gog (JSON)\n\n` +
			`Usage:\n` +
			`  gog.gmail.search --query 'newer_than:1d' --max 20\n\n` +
			`Notes:\n` +
			`  - Requires the gog CLI: https://github.com/steipete/gogcli\n` +
			`  - Set GOG_BIN to override the executable used (default: gog).\n` +
			`  - This command outputs an array of message objects (as a stream).\n`
		);
	},
	async run({ input, args, ctx }) {
		ctx.signal?.throwIfAborted();
		await drain(input);
		ctx.signal?.throwIfAborted();

		const query = String(args.query ?? "newer_than:1d");
		const max = Number(args.max ?? args.limit ?? 20);

		const gogBinRaw = String(ctx.env.GOG_BIN ?? "gog");

		const res = await runGog(ctx, gogBinRaw, [
			"gmail",
			"search",
			query,
			"--json",
			"--max",
			String(max),
		]);
		if (res.code !== 0) {
			throw new Error(`gog.gmail.search failed (${res.code ?? "?"}): ${res.stderr.slice(0, 400)}`);
		}

		let parsed: any;
		try {
			parsed = JSON.parse(res.stdout);
		} catch (_err) {
			throw new Error("gog.gmail.search expected JSON output");
		}

		// gog can return a page, an array of pages or a flat list of threads.
		const pages = Array.isArray(parsed) ? parsed : [parsed];
		const items = pages.flatMap((page) => (Array.isArray(page?.threads) ? page.threads : [page]));
		return { output: streamOf(items) };
	},
};
