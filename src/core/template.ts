import { getByPath } from "./value_path.js";
import { applyFilters } from "./filters.js";

function splitFilterChain(expr: string): string[] {
	const parts: string[] = [];
	let current = "";
	let i = 0;
	while (i < expr.length) {
		const ch = expr[i];
		if (ch === '"' || ch === "'") {
			const quote = ch;
			current += ch;
			i += 1;
			while (i < expr.length && expr[i] !== quote) {
				if (expr[i] === "\\" && i + 1 < expr.length) {
					current += expr[i] + expr[i + 1];
					i += 2;
				} else {
					current += expr[i];
					i += 1;
				}
			}
			if (i < expr.length) {
				current += expr[i];
				i += 1;
			}
		} else if (ch === "|") {
			parts.push(current.trim());
			current = "";
			i += 1;
		} else {
			current += ch;
			i += 1;
		}
	}
	parts.push(current.trim());
	return parts;
}

export function renderTemplate(
	tpl: string,
	ctx: unknown,
	options: { requireValues?: boolean } = {},
): string {
	return tpl.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_m, expr) => {
		const rawExpr = String(expr ?? "").trim();
		const parts = splitFilterChain(rawExpr);
		const key = parts[0];
		let val: unknown = key === "." || key === "this" ? ctx : getByPath(ctx, key);
		if (parts.length > 1) {
			val = applyFilters(val, parts.slice(1));
		}
		if (options.requireValues && (val === undefined || val === null || val === "")) {
			throw new Error(`empty template value for ${key}`);
		}
		if (val === undefined || val === null) return "";
		if (typeof val === "string") return val;
		if (typeof val === "number" || typeof val === "boolean") return String(val);
		return JSON.stringify(val);
	});
}
