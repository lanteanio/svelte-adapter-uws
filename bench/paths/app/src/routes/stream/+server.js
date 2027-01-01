const chunk = new TextEncoder().encode('x'.repeat(1023) + '\n');

/** Ten pieces of one kilobyte, each in a later turn of the event loop. */
export function GET() {
	let left = 10;
	return new Response(new ReadableStream({
		async pull(controller) {
			await new Promise((resolve) => setImmediate(resolve));
			controller.enqueue(chunk);
			if (--left === 0) controller.close();
		}
	}), { headers: { 'content-type': 'text/plain' } });
}
