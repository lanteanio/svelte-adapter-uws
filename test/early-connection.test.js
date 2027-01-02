// The part of the early connection that runs in SvelteKit's server:
// early-connection-real.test.js has it in a real build.

import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { EARLY_OFF, EARLY_ON, earlyScript, openEarly } from '../src/early-connection.js';

const REPORT = Symbol.for('svelte-adapter-uws.early');
const report = (options) => globalThis[REPORT]?.(options);
const on = { early: EARLY_ON, path: '/ws' };
const source = 'sha256-' + createHash('sha256').update(earlyScript('/ws')).digest('base64');

/** What SvelteKit generates, as far as it matters here. */
const generated = (csp = { mode: 'auto', directives: {}, reportOnly: {} }) => ({
	csp, templates: { app: ({ head, body }) => `<head>${head}</head>${body}` }
});

afterEach(() => { delete globalThis[REPORT]; });

/** One request: the page renders, then SvelteKit fills its template. */
async function render(options, getHooks, page = () => {}, body = '<script>__sveltekit_1 = {}</script>') {
	const { handle } = await getHooks();
	const resolve = async () => { await page(); await null; return options.templates.app({ head: '<title>x</title>', body }); };
	return handle ? handle({ event: {}, resolve }) : resolve();
}

describe('openEarly()', () => {
	it('adds the script to a page that reported the connection, ahead of its head', async () => {
		const options = generated();
		const getHooks = openEarly(options, () => ({}), on);
		expect(await render(options, getHooks, () => report())).toBe(
			`<head><script>${earlyScript('/ws')}</script><title>x</title></head><script>__sveltekit_1 = {}</script>`);
		expect(await render(options, getHooks)).toBe('<head><title>x</title></head><script>__sveltekit_1 = {}</script>');
	});

	it.each([
		['no options', [undefined], true],
		['options without a target', [{ debug: true }], true],
		['another server', [{ url: 'wss://other.test/ws' }], false],
		['a url from a function', [{ resolveUrl() {} }], false],
		['a request before the upgrade', [{ auth: true }], false],
		['another path', [{ path: '/live' }], false],
		['options after the first use', [undefined, { auth: true }], true],
		['the first use after options', [{ auth: true }, undefined], false]
	])('follows the first report: %s', async (_name, reports, expected) => {
		const options = generated();
		const getHooks = openEarly(options, () => ({}), on);
		expect((await render(options, getHooks, () => reports.forEach(report))).includes('new WebSocket')).toBe(expected);
	});

	it('keeps the hooks of the app, and their handle sees the same input', async () => {
		const options = generated();
		const handleError = () => {};
		const seen = [];
		const getHooks = openEarly(options, async () => ({ handleError, handle: ({ event, resolve }) => { seen.push(event); return resolve(event); } }), on);
		expect((await getHooks()).handleError).toBe(handleError);
		expect(await render(options, getHooks, () => report())).toContain('new WebSocket');
		expect(seen).toEqual([{}]);
	});

	it('leaves everything alone when the build has switched it off', async () => {
		expect(EARLY_OFF).toHaveLength(EARLY_ON.length);
		const options = generated();
		const { app } = options.templates;
		const hooks = () => ({});
		expect(openEarly(options, hooks, { early: EARLY_OFF, path: '/ws' })).toBe(hooks);
		expect(options.templates.app).toBe(app);
	});

	it.each([
		['no options', () => undefined],
		['no templates', () => ({ csp: {} })],
		['a template in another form', () => ({ templates: { app: '<html>' } })],
		['frozen templates', () => ({ templates: Object.freeze({ app: () => '' }) })],
		['a policy in another form', () => generated({ directives: { 'script-src': "'self'" } })],
		['a frozen policy', () => generated({ directives: Object.freeze({ 'script-src': ['self'] }) })]
	])('adds nothing and throws nothing with %s', async (_name, make) => {
		const options = make();
		const app = options?.templates?.app;
		const hooks = () => ({});
		expect(openEarly(options, hooks, on)).toBe(hooks);
		expect(options?.templates?.app).toBe(app);
		expect(globalThis[REPORT]).toBeUndefined();
	});

	it.each([['nothing', undefined], ['a handle in another form', { handle: [] }]])('passes on hooks that are %s', async (_name, hooks) => {
		expect(await openEarly(generated(), () => hooks, on)()).toEqual(hooks ?? { handle: expect.any(Function) });
	});

	it('leaves a page alone that has no client or another form', async () => {
		const options = generated();
		const getHooks = openEarly(options, () => ({}), on);
		expect(await render(options, getHooks, () => report(), '<p>no client</p>')).not.toContain('new WebSocket');
		const { handle } = await getHooks();
		const html = await handle({ event: {}, resolve: async () => { report(); return options.templates.app({ head: ['x'], body: '__sveltekit_1' }); } });
		expect(html).not.toContain('new WebSocket');
	});

	it.each([
		['script-src', { 'script-src': ['self'] }, { 'script-src': ['self', source] }],
		['default-src', { 'default-src': ['self'] }, { 'default-src': ['self'], 'script-src': ['self', source] }],
		['script-src-elem', { 'script-src': ['unsafe-inline'], 'script-src-elem': ['self'] }, { 'script-src': ['unsafe-inline'], 'script-src-elem': ['self', source] }],
		['strict-dynamic', { 'script-src': ['unsafe-inline', 'strict-dynamic'] }, { 'script-src': ['unsafe-inline', 'strict-dynamic', source] }],
		// A hash would switch unsafe-inline off for every other script.
		['unsafe-inline', { 'script-src': ['self', 'unsafe-inline'] }, { 'script-src': ['self', 'unsafe-inline'] }],
		['no policy for scripts', { 'img-src': ['self'] }, { 'img-src': ['self'] }]
	])('allows the script in a policy with %s', (_name, before, after) => {
		const options = generated({ directives: structuredClone(before), reportOnly: structuredClone(before) });
		openEarly(options, () => ({}), on);
		expect(options.csp).toEqual({ directives: after, reportOnly: after });
	});

	it('cannot be ended early by the path', () => {
		expect(earlyScript('/a</script>b')).not.toContain('</script');
	});
});
