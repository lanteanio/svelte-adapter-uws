// A page that opens the shared connection while it starts can open it as soon
// as the browser reads the HTML, several round trips before its modules have
// run. The Vite plugin adds openEarly() to the module that SvelteKit generates
// for its server; client-connection.js takes the socket over.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

// The build knows the exports of the WebSocket handler only at its end, and then
// puts the second text over the first. They have the same length, so positions in
// a source map stay right.
export const EARLY_OFF = 'early-connection-off';
export const EARLY_ON = 'early-connection-on ';

/**
 * The inline script of such a page. It keeps what happens to the socket until
 * the client takes it, and closes a socket that nobody has taken after ten
 * seconds or when the page is left. No id or name in the page can be found
 * under a symbol, unlike under a property with a name. A client that could not
 * use the socket leaves a note for the next page of this tab. The text is the same for every page of an
 * app, so one hash in the Content Security Policy allows it. A browser that
 * forbids the connection may throw: the client then reports it, as it did.
 * @param {string} path the WebSocket path
 */
export function earlyScript(path) {
	// "<" cannot end the script element early.
	const target = JSON.stringify(path).replaceAll('<', '\\u003c');
	return `try{let n="svelte-adapter-uws.early",k=Symbol.for(n);if(!sessionStorage[n]){let o={e:[],t:performance.now()},s=o.s=new WebSocket(location.origin.replace("http","ws")+${target}),c=()=>{window[k]&&(window[k]=s.close())};s.binaryType="arraybuffer";s.onopen=s.onmessage=s.onerror=s.onclose=v=>o.e.push(v);window[k]=o;setTimeout(c,1e4);addEventListener("pagehide",c)}}catch{}`;
}

/**
 * Allow the script where SvelteKit would allow its own.
 * @param {Record<string, any> | undefined} directives
 * @param {string} source
 */
function allow(directives, source) {
	if (!directives) return;
	/** @param {string[] | undefined} list */
	const restricted = (list) => {
		if (!list) return false;
		if (!Array.isArray(list)) throw new TypeError('not a list of sources');
		return !list.includes('unsafe-inline') || list.includes('strict-dynamic');
	};
	const scripts = directives['script-src'] || directives['default-src'];
	if (restricted(scripts)) directives['script-src'] = [...scripts, source];
	const elements = directives['script-src-elem'];
	if (restricted(elements)) directives['script-src-elem'] = [...elements, source];
}

/**
 * Put the script into every page that asks for the connection while the server
 * renders it. Only the render knows that: a page can import the client and use
 * it after a click, or only for some visitors. Where SvelteKit generated
 * something else than expected here, pages go out as they are and the client
 * opens the connection.
 * @param {any} options what SvelteKit generated
 * @param {() => any} getHooks
 * @param {{ early: string, path: string }} settings
 * @returns {() => any} the hooks, with a store around each request
 */
export function openEarly(options, getHooks, { early, path }) {
	// Not compared with EARLY_ON: that would put the text into the same file.
	if (!early.endsWith('on ')) return getHooks;
	const app = options?.templates?.app;
	if (typeof app !== 'function') return getHooks;

	/** @type {AsyncLocalStorage<{ opens?: boolean }>} */
	const requests = new AsyncLocalStorage();
	const script = earlyScript(path);
	try {
		const source = 'sha256-' + createHash('sha256').update(script).digest('base64');
		allow(options.csp?.directives, source);
		allow(options.csp?.reportOnly, source);
		// Last, so a page never has a script that its policy forbids.
		options.templates.app = (/** @type {any} */ page) => app(
			// A page with csr = false has no script of SvelteKit and never starts a client.
			requests.getStore()?.opens && typeof page?.head === 'string' && String(page.body).includes('__sveltekit_')
				? { ...page, head: `<script>${script}</script>${page.head}` }
				: page
		);
	} catch {
		// Frozen, or a policy in another form.
		return getHooks;
	}

	// The client calls this on the server with the options of connect(). The
	// first call decides, as it does in the browser. Another server, a request
	// before the upgrade and another path are not ours to guess.
	/** @type {any} */ (globalThis)[Symbol.for('svelte-adapter-uws.early')] = (/** @type {any} */ connect) => {
		const request = requests.getStore();
		if (request) request.opens ??= !(connect?.url || connect?.resolveUrl || connect?.auth) && (connect?.path ?? '/ws') === path;
	};

	return async () => {
		const hooks = await getHooks();
		const handle = hooks?.handle ?? ((/** @type {any} */ { event, resolve }) => resolve(event));
		if (typeof handle !== 'function') return hooks;
		return { ...hooks, handle: (/** @type {any} */ input) => requests.run({}, handle, input) };
	};
}
