// New data for each request, so nothing is shared between visitors.
export function load({ url }) {
	const count = Number(url.searchParams.get('n') ?? 50);
	return { rows: Array.from({ length: count }, (_, i) => ({ id: i + 1, name: 'Item ' + (i + 1), price: ((i * 37) % 100) + 0.5 })) };
}
