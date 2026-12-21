import { StringDecoder } from "node:string_decoder";

// A chunk may end midway through a character on the line after this prompt.
const unreadInput = new WeakMap<NodeJS.ReadableStream, { text: string; decoder: StringDecoder }>();
type ObservableReadableStream = NodeJS.ReadableStream & {
	readableEnded?: boolean;
	destroyed?: boolean;
	closed?: boolean;
};

export function readLineFromStream(
	stream: NodeJS.ReadableStream,
	opts?: { timeoutMs?: number; signal?: AbortSignal },
) {
	const timeoutMs = Number(opts?.timeoutMs ?? 0);
	const signal = opts?.signal;
	const observableStream = stream as ObservableReadableStream;

	return new Promise<string>((resolve, reject) => {
		let settled = false;
		const pending = unreadInput.get(stream);
		const decoder = pending?.decoder ?? new StringDecoder("utf8");
		let buf = pending?.text ?? "";
		unreadInput.delete(stream);
		let timer: NodeJS.Timeout | null = null;

		const cleanup = () => {
			stream.off("data", onData);
			stream.off("end", onEnd);
			stream.off("close", onEnd);
			stream.off("error", onError);
			stream.pause();
			signal?.removeEventListener("abort", onAbort);
			if (timer) clearTimeout(timer);
		};

		const finish = (value: string) => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(value);
		};

		const fail = (err: Error) => {
			if (settled) return;
			settled = true;
			unreadInput.delete(stream);
			cleanup();
			reject(err);
		};

		const consumeLine = () => {
			const idx = buf.indexOf("\n");
			if (idx === -1) return false;
			unreadInput.set(stream, { text: buf.slice(idx + 1), decoder });
			finish(buf.slice(0, idx));
			return true;
		};

		const onData = (chunk: Buffer | string) => {
			buf += Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
			consumeLine();
		};

		const onEnd = () => {
			// Some closed pipes still have buffered bytes. read() also emits data.
			stream.off("data", onData);
			let chunk: Buffer | string | null;
			while (!settled && (chunk = stream.read()) !== null) onData(chunk);
			if (!settled) finish(buf + decoder.end());
		};
		const onError = (err: Error) => fail(err);
		const onAbort = () => {
			const reason = signal?.reason;
			fail(reason instanceof Error ? reason : new Error("Input read aborted"));
		};

		if (signal?.aborted) {
			onAbort();
			return;
		}

		if (timeoutMs > 0) {
			timer = setTimeout(() => {
				fail(new Error(`Timed out waiting for input (${timeoutMs}ms)`));
			}, timeoutMs);
		}

		if (consumeLine()) return;
		stream.on("end", onEnd);
		stream.on("close", onEnd);
		stream.on("error", onError);
		signal?.addEventListener("abort", onAbort, { once: true });
		if (observableStream.readableEnded || observableStream.destroyed || observableStream.closed) {
			onEnd();
			return;
		}
		stream.on("data", onData);
		stream.resume();
	});
}
