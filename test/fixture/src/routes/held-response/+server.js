// Answers every request for one `id` with the same Response object, the way an
// app that keeps its answer in a module variable does. `gather=N` lets N
// requests arrive before the first of them is answered.

const TEXT = { 'content-type': 'text/plain' };
const make = {
	text: () => new Response('held page', { headers: TEXT }),
	public: () => new Response('held page', { headers: { ...TEXT, 'cache-control': 'public' } }),
	large: () => new Response('x'.repeat(2 * 1024 * 1024), { headers: TEXT }),
	late: () => new Response(new ReadableStream({
		async start(controller) {
			globalThis.__heldLate = Promise.withResolvers();
			await globalThis.__heldLate.promise;
			controller.enqueue(new TextEncoder().encode('held page'));
			controller.close();
		}
	}), { headers: { ...TEXT, 'cache-control': 'public' } }),
	empty: () => new Response('', { headers: TEXT }),
	emptypublic: () => new Response('', { headers: { ...TEXT, 'cache-control': 'public' } }),
	null: () => new Response(null, { headers: TEXT })
};
const held = new Map();
const gates = new Map();

export async function GET({ url }) {
	const id = url.searchParams.get('id');
	const gather = Number(url.searchParams.get('gather') ?? 0);
	if (gather > 0) {
		let gate = gates.get(id);
		if (gate === undefined) {
			gate = { arrived: 0 };
			gate.open = new Promise((resolve) => { gate.release = resolve; });
			gates.set(id, gate);
		}
		if (++gate.arrived === gather) gate.release();
		await gate.open;
	}
	if (!held.has(id)) held.set(id, make[url.searchParams.get('kind')]());
	return held.get(id);
}
export const POST = GET;
