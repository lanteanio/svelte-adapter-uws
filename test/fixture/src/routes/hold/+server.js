// For the proxy tests: an answer after `wait` ms, one that blocks the whole
// server for `block` ms, or one with a Link header of `link` characters. It blocks
// where the request arrives, not in a timer: the server then looks for idle
// connections to close before it reads what came in meanwhile.
async function answer({ url }) {
	const number = (name) => Number(url.searchParams.get(name) ?? 0);
	if (number('wait')) await new Promise((resolve) => setTimeout(resolve, number('wait')));
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, number('block'));
	return new Response('done', number('link') ? { headers: { link: '</x>; rel="preload"; '.padEnd(number('link'), 'x') } } : undefined);
}
export const GET = answer;
export const POST = answer;
