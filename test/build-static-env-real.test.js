import { describe, expect, it, vi } from 'vitest';
import { renderStaticEnv } from '../src/build-config.js';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

it('skips reserved static environment bindings with a warning that omits their values', () => {
	const warn = vi.fn();
	const env = { class: 'private-value', arguments: 'private-value', Value: 'kept', PUBLIC_value: 'public' };
	expect(renderStaticEnv(env, '', 'PUBLIC_', false, warn)).toBe('export const Value = "kept";');
	expect(warn.mock.calls.map(([message]) => message)).toEqual([
		'[adapter-uws] Skipping reserved environment key "class" in $env/static/private.',
		'[adapter-uws] Skipping reserved environment key "arguments" in $env/static/private.'
	]);
	expect(renderStaticEnv(env, 'PUBLIC_', '', true, warn)).toBe('export const PUBLIC_value = "public";');
});

(hasUWS ? describe : describe.skip)('the generated native runtime', () => {
	it('boots a template containing a CSS comment and serves a static env fallback value', async () => {
		const server = await startRealRuntime({ variant: 'staticenvtemplate' });
		try {
			const res = await fetch(server.httpUrl + '/__ws/auth', {
				method: 'POST', headers: { 'x-requested-with': 'XMLHttpRequest' }
			});
			expect(res.status).toBe(200);
			expect(await res.text()).toBe('fallback-ok');
		} finally {
			await server.stop();
		}
	}, 400000);
});
