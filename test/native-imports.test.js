import { describe, expect, it } from 'vitest';
import { checkNativeImports, nativeImports } from '../scripts/check-native-imports.js';

describe('verified native import boundary', () => {
	it('checks every source module and maintenance script, including generated runtime inputs', () => {
		expect(checkNativeImports()).toEqual([]);
	});
	it.each([
		"import uWS from 'uWebSockets.js';",
		"export * from 'uWebSockets.js';",
		"export { App } from 'uWebSockets.js';",
		"await import('uWebSockets.js');",
		"require('uWebSockets.js');",
		"req.resolve('uWebSockets.js');",
		"const native = createRequire(import.meta.url); native('uWebSockets.js');",
		"import { createRequire as make } from 'node:module'; const load = make(import.meta.url); load.resolve('uWebSockets.js/uws.js');",
		"import { createRequire as make } from 'module'; make(import.meta.url).resolve('uWebSockets.js');",
		"import mod from 'node:module'; mod.createRequire(import.meta.url)('uWebSockets.js');",
		"import * as mod from 'module'; const load = mod.createRequire(import.meta.url); load.resolve('uWebSockets.js');",
		"createRequire(import.meta.url).resolve('uWebSockets.js');",
		"import.meta.resolve('uWebSockets.js');",
		"createRequire(import.meta.url)('uWebSockets.js');",
		"await import(`uWebSockets.js`);",
		"await import('uWebSockets' + '.js');"
	])('refuses an executable bare native request: %s', source => {
		expect(nativeImports(source)).toHaveLength(1);
	});
	it('ignores comments, type documentation, unrelated strings and verified-loader imports', () => {
		expect(nativeImports("/** @type {import('uWebSockets.js').HttpResponse} */\nconst name = 'uWebSockets.js';\nimport native from 'svelte-adapter-uws/internal/native';")).toEqual([]);
	});
});
