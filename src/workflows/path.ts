import { stat } from "node:fs/promises";
import path from "node:path";

export const WORKFLOW_FILE_EXTENSIONS = [".lobster", ".yaml", ".yml", ".json"];

export async function resolveWorkflowFile(candidate: string, cwd = process.cwd()) {
	const resolved = path.isAbsolute(candidate) ? candidate : path.resolve(cwd, candidate);
	if (!(await stat(resolved)).isFile()) throw new Error("Workflow path is not a file");
	if (!WORKFLOW_FILE_EXTENSIONS.includes(path.extname(resolved).toLowerCase())) {
		throw new Error("Workflow file must end in .lobster, .yaml, .yml, or .json");
	}
	return resolved;
}
