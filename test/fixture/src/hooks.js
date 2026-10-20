// One rerouted path, so a body budget can be seen to follow the path the
// client requested: `/body-budget/rerouted` renders as `/body-budget/small`,
// which carries a budget of its own. Every other path is left alone.
/** @type {import('@sveltejs/kit').Reroute} */
export function reroute({ url }) {
	if (url.pathname === '/body-budget/rerouted') return '/body-budget/small';
}
