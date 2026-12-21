import { stateEnv } from "../state_env.js";
import { drain, streamOf } from "../../streams.js";
import type { LobsterOptions } from "../Lobster.js";
import { readStateJsonWithLock, writeStateJson } from "../../state/store.js";

export function stateGet(key) {
	if (!key) throw new Error("stateGet requires a key");

	return {
		type: "state.get",
		key,

		async run({ input, ctx }) {
			await drain(input);
			return { output: streamOf([await readState(key, ctx)]) };
		},
	};
}

export function stateSet(key) {
	if (!key) throw new Error("stateSet requires a key");

	return {
		type: "state.set",
		key,

		async run({ input, ctx }) {
			const items = [];
			for await (const item of input) {
				items.push(item);
			}

			const value = items.length === 1 ? items[0] : items;

			await writeState(key, value, ctx);
			return { output: streamOf([value]) };
		},
	};
}

export const state = {
	get: stateGet,
	set: stateSet,
};

export async function readState(key, ctx: LobsterOptions = {}) {
	return readStateJsonWithLock({ env: stateEnv(ctx), key, signal: ctx?.signal });
}

export async function writeState(key, value, ctx: LobsterOptions = {}) {
	await writeStateJson({ env: stateEnv(ctx), key, value, signal: ctx?.signal });
}
