import { stateEnv } from "../state_env.js";
import { streamOf } from "../../streams.js";
import type { LobsterOptions } from "../Lobster.js";
import { diffAndStore } from "../../state/store.js";

export function diffLast(key, options: { changesOnly?: boolean } = {}) {
	if (!key) throw new Error("diffLast requires a key");

	const changesOnly = options.changesOnly === true;

	return {
		type: "diff.last",
		key,

		async run({ input, ctx }) {
			const items = [];
			for await (const item of input) {
				items.push(item);
			}

			const value = items.length === 1 ? items[0] : items;

			const { before, after, changed } = await diffAndStoreValue(key, value, ctx);
			const result =
				changesOnly && !changed
					? { kind: "diff.last", key, changed, suppressed: true }
					: { kind: "diff.last", key, changed, before, after };
			return { output: streamOf([result]) };
		},
	};
}

export async function diffAndStoreValue(key, value, ctx: LobsterOptions = {}) {
	return diffAndStore({ env: stateEnv(ctx), key, value, signal: ctx?.signal });
}
