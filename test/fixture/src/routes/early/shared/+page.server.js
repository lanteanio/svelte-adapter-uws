// One render for all visitors without cookies that ask while it runs.
export async function load({ setHeaders }) {
	setHeaders({ 'cache-control': 'public, s-maxage=60' });
	await new Promise((resolve) => setTimeout(resolve, 100));
}
