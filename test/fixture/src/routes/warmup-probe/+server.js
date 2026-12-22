// Records every request this worker answered here, in order, with whether the
// platform called it the boot warmup render, and answers with the list. A
// build that warms this path therefore shows, on the first real request a
// worker serves, whether that worker had warmed before it took traffic.
import { threadId } from 'node:worker_threads';

/** @type {Array<{ warmup: boolean, ready: boolean | undefined }>} */
const seen = [];

/** @type {import('@sveltejs/kit').RequestHandler} */
export function GET({ request, platform }) {
	const warmup = platform?.isWarmupRequest?.(request) === true;
	seen.push({ warmup, ready: platform?.ready });
	console.log(`__WARMUP_PROBE__ thread=${threadId} warmup=${warmup}`);
	return new Response(JSON.stringify({ thread: threadId, seen }), {
		headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
	});
}
