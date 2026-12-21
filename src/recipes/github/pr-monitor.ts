import { buildPrChangeSummary, formatPrChangeMessage } from "./snapshot.js";
import { Lobster } from "../../sdk/index.js";
import { diffLast } from "../../sdk/primitives/diff.js";
import { ghPrView } from "./stages/pr-view.js";

export function prMonitor(options) {
	const { repo, pr, changesOnly = false, summaryOnly = false } = options;
	const key = options.key ?? `github.pr:${repo}#${pr}`;

	if (!repo) throw new Error("prMonitor requires repo");
	if (!pr) throw new Error("prMonitor requires pr");

	return new Lobster({ signal: options.signal })
		.pipe(ghPrView({ repo, pr }))
		.pipe(diffLast(key))
		.pipe((results) => {
			const diffResult = results[0];
			const current = diffResult.after;
			const before = diffResult.before;
			const changed = diffResult.changed;

			if (changesOnly && !changed) {
				return [
					{
						kind: "github.pr.monitor",
						repo,
						pr: Number(pr),
						key,
						changed: false,
						suppressed: true,
					},
				];
			}

			const summary = buildPrChangeSummary(before, current);

			if (summaryOnly) {
				return [
					{
						kind: "github.pr.monitor",
						repo,
						pr: Number(pr),
						key,
						changed,
						summary,
						prInfo: {
							number: current.number,
							title: current.title,
							url: current.url,
							state: current.state,
							updatedAt: current.updatedAt,
						},
					},
				];
			}

			return [
				{
					kind: "github.pr.monitor",
					repo,
					pr: Number(pr),
					key,
					changed,
					summary,
					prSnapshot: current,
				},
			];
		})
		.meta({
			name: "github.pr.monitor",
			description: "Monitor PR state and detect changes",
			requires: ["gh"],
			args: {
				repo: { type: "string", required: true, description: "Repository (owner/repo)" },
				pr: { type: "number", required: true, description: "PR number" },
				key: { type: "string", description: "State key override" },
				changesOnly: { type: "boolean", default: false, description: "Only output when changed" },
				summaryOnly: { type: "boolean", default: false, description: "Return compact summary" },
			},
		});
}

prMonitor.meta = {
	name: "github.pr.monitor",
	description: "Monitor PR state and detect changes",
	requires: ["gh"],
	args: {
		repo: { type: "string", required: true },
		pr: { type: "number", required: true },
		key: { type: "string" },
		changesOnly: { type: "boolean", default: false },
		summaryOnly: { type: "boolean", default: false },
	},
};

export function prMonitorNotify(options) {
	const { repo, pr } = options;
	const key = options.key ?? `github.pr:${repo}#${pr}`;

	if (!repo) throw new Error("prMonitorNotify requires repo");
	if (!pr) throw new Error("prMonitorNotify requires pr");

	return new Lobster({ signal: options.signal })
		.pipe(ghPrView({ repo, pr }))
		.pipe(diffLast(key, { changesOnly: true }))
		.pipe((results) => {
			const diffResult = results[0];

			if (diffResult.suppressed) {
				return [{ kind: "github.pr.monitor.notify", suppressed: true }];
			}

			const current = diffResult.after;
			const before = diffResult.before;
			const summary = buildPrChangeSummary(before, current);

			const message = formatPrChangeMessage({
				repo,
				pr: Number(pr),
				changedFields: summary.changedFields,
				prInfo: current,
			});

			return [
				{
					kind: "github.pr.monitor.notify",
					changed: true,
					repo,
					pr: Number(pr),
					message,
					prInfo: {
						number: current.number,
						title: current.title,
						url: current.url,
						state: current.state,
					},
					summary,
				},
			];
		})
		.meta({
			name: "github.pr.monitor.notify",
			description: "Emit a notification message when PR changes",
			requires: ["gh"],
			args: {
				repo: { type: "string", required: true },
				pr: { type: "number", required: true },
				key: { type: "string" },
			},
		});
}

prMonitorNotify.meta = {
	name: "github.pr.monitor.notify",
	description: "Emit a notification message when PR changes",
	requires: ["gh"],
	args: {
		repo: { type: "string", required: true },
		pr: { type: "number", required: true },
		key: { type: "string" },
	},
};
