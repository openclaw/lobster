import { runAbortableProcess } from "../../abortable_process.js";

export function runGog(ctx, binary: string, args: string[]) {
	const script = /\.(mjs|cjs|js|ts)$/i.test(binary);
	return runAbortableProcess({
		command: script ? process.execPath : binary,
		argv: script ? [binary, ...args] : args,
		env: { ...process.env, ...ctx.env },
		cwd: process.cwd(),
		signal: ctx.signal,
		assertInvocationCurrent: ctx.assertInvocationCurrent,
		forceTerminationSignal: ctx.forceTerminationSignal,
		notFoundMessage: "gog not found on PATH (install: https://github.com/steipete/gogcli)",
	});
}
