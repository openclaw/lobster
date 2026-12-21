import { drain, streamOf } from "../../streams.js";
import { listWorkflows } from "../../workflows/registry.js";

export const workflowsListCommand = {
	name: "workflows.list",
	meta: {
		description: "List available Lobster workflows",
		argsSchema: { type: "object", properties: {}, required: [] },
		sideEffects: [],
	},
	help() {
		return `workflows.list — list available Lobster workflows\n\nUsage:\n  workflows.list\n\nNotes:\n  - Intended for OpenClaw to discover workflows dynamically.\n`;
	},
	async run({ input }) {
		await drain(input);
		return { output: streamOf(listWorkflows()) };
	},
};
