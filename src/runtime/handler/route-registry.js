// Record-and-replay registry for the app's route registrations.
//
// uWS SNI server names each carry their OWN router: `addServerName` creates an
// empty per-domain router, and every HTTP request on a connection whose SNI
// matched that name is routed through the domain router INSTEAD of the app's
// main router. An empty domain router force-closes every request (uWS closes
// the socket when no route matches), so any server name the TLS hot-reload
// registers must have the app's full route set replayed onto its domain
// router - and replayed again after every reload, because a cert swap is
// removeServerName + addServerName, which replaces the domain router with a
// fresh empty one.
//
// `registerRoute` both applies a registration to the app now (the main router)
// and records it for later replay; `mirrorRoutes` replays the recorded set
// onto each host's domain router. Handlers are shared by reference - a domain
// router dispatches into the exact same closures as the main router, so
// behavior (SSR, WS upgrade, health, admin) is identical whichever router a
// connection resolves to.

import { guardRoute } from '../utils/named-connections.js';

/** @type {WeakMap<object, Array<{ method: string, args: any[] }>>} */
const recordedByApp = new WeakMap();

/**
 * Every exact path registered without a percent-escape - no segment starting
 * with `*` or `:`, which the router reads as a wildcard and a parameter - which
 * is every such path
 * the adapter mounts ahead of the catch-all: the probes, the auth path, the
 * waiting-room pages, and the WebSocket path unless its GET route yields to
 * the application (`yieldsToApp`). One set per module rather than per app:
 * a worker runs one runtime, and its SNI domain routers replay the same
 * paths. @type {Set<string>}
 */
const exactMounts = new Set();

/**
 * The exact mounts spelled with percent-escapes, by their decoded reading.
 * uWS matches such a mount only in its written spelling, while SvelteKit's
 * router reads the decoded path, so any other spelling decoding onto it -
 * lowercase hex, a raw character the escape stands for - would reach the app
 * as the mounted path. Kept apart from `exactMounts`, which the catch-all also
 * reads after its own ASCII decode: an escaped spelling there would match a
 * target that only decodes to that spelling (`%2520` to `%20`), a different
 * path. Empty unless a mount carries an escape, so a request pays for the
 * lookup only on a deployment that has one.
 * @type {Map<string, string>}
 */
const escapedMounts = new Map();

const ESCAPE_RUN = /(?:%[0-9A-Fa-f]{2})+/g;

/**
 * `path` with each run of escapes decoded where it forms UTF-8 text, and left
 * as written where it does not, so a malformed escape does not hide the rest.
 * @param {string} path
 */
function decodedReading(path) {
	return path.replace(ESCAPE_RUN, (run) => {
		try { return decodeURIComponent(run); } catch { return run; }
	});
}

/**
 * The page path SvelteKit answers `path` for. A route-resolution request
 * (`/__route.js`) and a data request (`/__data.json`, `.html__data.json`) are
 * answered for the page in front of the suffix, and a data request for a page
 * spelled with a trailing slash carries that slash in a query parameter,
 * read here as SvelteKit reads it - parsed only when a mount is at stake.
 *
 * `/healthz/` is left to the application, and its data with it. uWS never
 * routes that pathname to the mount, so it is not a spelling the adapter
 * shadows; SvelteKit's router matches it to the same route as `/healthz`, and
 * whether it redirects the page, serves it or both is the application's
 * `trailingSlash`, which the catch-all cannot see. Refusing it would break a
 * page an app serves there on purpose.
 *
 * @param {string} path
 * @param {string | undefined} query
 */
function kitPagePath(path, query) {
	if (path.endsWith('/__route.js')) return path.slice(0, -11) || '/';
	let page;
	if (path.endsWith('/__data.json')) page = path.slice(0, -12);
	else if (path.endsWith('.html__data.json')) page = path.slice(0, -16) + '.html';
	else return path;
	// Parsed behind a `?` of its own: the constructor drops one leading `?`, and
	// a query that itself begins with one (`??name=1`) keeps it in the first
	// name, as the request URL SvelteKit parses does.
	if (query && (exactMounts.has(page + '/') || exactMounts.has(page || '/')) &&
		new URLSearchParams('?' + query).get('x-sveltekit-trailing-slash') === '1') page += '/';
	return page || '/';
}

/**
 * Take a path back out of the exact mounts: its route yields the requests the
 * catch-all could see on to the application, so the path's pages, their data
 * and any spelling that resolves onto it are the application's.
 *
 * @param {string} path
 */
export function yieldsToApp(path) {
	exactMounts.delete(path);
	escapedMounts.delete(decodedReading(path));
}

/**
 * Whether `path`, read as SvelteKit's router reads it, is an exact mount that
 * the raw target `raw` does not spell. The catch-all refuses such a target: it
 * was routed past the mount on its raw spelling and would reach the app's
 * router as the mounted path. The raw spelling itself reaches the catch-all
 * only for a method the mount does not answer, and goes on to the app.
 *
 * A mount spelled with escapes is judged by decoded readings instead. Without
 * one that costs one size check; with one, a page carrying no escape is its own
 * decoded reading and costs one lookup.
 *
 * @param {string} path  the raw target or its resolved reading
 * @param {string} raw  the raw target
 * @param {string} [query]  the raw query, which carries a data request's trailing slash
 */
export function entersExactMount(path, raw, query) {
	const page = kitPagePath(path, query);
	if (page !== raw && exactMounts.has(page)) return true;
	if (escapedMounts.size === 0) return false;
	const mount = escapedMounts.get(page.includes('%') ? decodedReading(page) : page);
	return mount !== undefined && mount !== raw;
}

/**
 * `entersExactMount` for the catch-all's ASCII-decoded reading, which is
 * checked against the plain mounts only: decoding it again for an escaped
 * mount would read `%2520` as a space.
 *
 * @param {string} decoded  an ASCII-decoded reading of the raw target
 * @param {string} raw  the raw target
 * @param {string} [query]  the raw query
 */
export function entersPlainMount(decoded, raw, query) {
	const page = kitPagePath(decoded, query);
	return page !== raw && exactMounts.has(page);
}

/**
 * Register a route on the app (its current registration target - the main
 * router at module setup) and record it for later mirroring. Recordings are
 * kept per app, so two apps in one process (or one per test) never see each
 * other's routes.
 *
 * @param {any} app  the uWS app
 * @param {string} method  the registration method ('get' | 'post' | 'any' | 'ws' | ...)
 * @param {...any} args  the registration arguments, recorded by reference
 */
export function registerRoute(app, method, ...args) {
	let recorded = recordedByApp.get(app);
	if (!recorded) {
		recorded = [];
		recordedByApp.set(app, recorded);
	}
	recorded.push({ method, args });
	// A WebSocket route takes upgrades only; the GET route beside it says whose
	// the path's pages are.
	if (method !== 'ws' && typeof args[0] === 'string' && !/(?:^|\/)[*:]/.test(args[0])) {
		if (args[0].includes('%')) escapedMounts.set(decodedReading(args[0]), args[0]);
		else exactMounts.add(args[0]);
	}
	app[method](...args);
}

/**
 * Replay every recorded registration onto each host's SNI domain router.
 * `app.domain(host)` switches the app's registration target to that host's
 * router; the final `app.domain('')` can never match a registered name, which
 * is uWS's way of switching the target back to the main router. Synchronous
 * throughout - no handshake or request can interleave with the replay.
 *
 * @param {any} app  the uWS app
 * @param {string[]} hosts  the SNI hosts whose domain routers need the routes
 * @param {(res: any) => boolean} [admit]  asked ahead of each request that such a router gets
 */
export function mirrorRoutes(app, hosts, admit) {
	const recorded = recordedByApp.get(app);
	if (!recorded || recorded.length === 0 || hosts.length === 0) return;
	const routes = admit === undefined ? recorded : recorded.map(({ method, args }) =>
		({ method, args: [...args.slice(0, -1), guardRoute(args[args.length - 1], admit)] }));
	for (const host of hosts) {
		app.domain(host);
		for (const { method, args } of routes) app[method](...args);
	}
	app.domain('');
}
