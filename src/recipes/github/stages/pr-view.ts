import { drain, streamOf } from "../../../streams.js";
import { runGithubPr, parseGithubPr } from "../read_pr.js";

export function ghPrView(options) {
	const { repo, pr } = options;

	if (!repo) throw new Error("ghPrView requires repo");
	if (!pr) throw new Error("ghPrView requires pr");

	return {
		type: "github.pr.view",
		repo,
		pr,

		async run({ input, ctx }) {
			await drain(input);
			const stdout = await runGithubPr({
				repo,
				pr,
				fields: options.fields,
				env: ctx.env,
				cwd: process.cwd(),
				signal: ctx.signal,
				forceTerminationSignal: ctx.forceTerminationSignal,
			});

			return { output: streamOf([parseGithubPr(stdout)]) };
		},
	};
}
