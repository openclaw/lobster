// Eager stages still expose a lazy stream. Returning an array instead would
// make downstream input replayable and change requestInput suspension rules.
export async function* streamOf<T>(items: Iterable<T>) {
	for (const item of items) yield item;
}

export async function drain(input: AsyncIterable<unknown>) {
	for await (const _item of input) {
		// Finish upstream effects even when this stage ignores their results.
	}
}
