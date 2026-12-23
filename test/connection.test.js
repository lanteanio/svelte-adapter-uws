import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { connectionSessionId, messageText } from '../src/connection.js';
import { WS_SESSION_ID } from '../src/testing.js';

describe('production connection context', () => {
	it('reads the adapter transport session without exposing its storage slot', () => {
		const userData = { [WS_SESSION_ID]: 'transport-session-7' };
		const connection = { getUserData: () => userData };
		expect(connectionSessionId(connection)).toBe('transport-session-7');
	});

	it('returns undefined for absent, malformed, and closed connection state', () => {
		expect(connectionSessionId({ getUserData: () => ({}) })).toBeUndefined();
		expect(connectionSessionId({ getUserData: () => ({ [WS_SESSION_ID]: 7 }) })).toBeUndefined();
		expect(connectionSessionId({ getUserData() { throw new Error('closed'); } })).toBeUndefined();
	});

	it('reads the text of a message only from the context the runtime made', () => {
		// As an adapter whose runtime receives strings builds it.
		const contextOf = (value) => {
			const slot = { text: value };
			let bytes;
			const context = {
				get data() { slot.text = undefined; return bytes ??= new TextEncoder().encode(value).buffer; },
				set data(assigned) { slot.text = undefined; bytes = assigned; },
				[Symbol.for('adapter-uws.ws.message-text')]: slot
			};
			slot.owner = context;
			return context;
		};
		expect(messageText(contextOf('{"rpc":"\u00fc"}'))).toBe('{"rpc":"\u00fc"}');
		expect(messageText(contextOf(''))).toBe('');
		// A wrapper that changes the data leaves no old text behind.
		const other = new ArrayBuffer(1);
		expect(messageText({ ...contextOf('old'), data: other })).toBeUndefined();
		expect(messageText(Object.create(contextOf('old'), { data: { value: other } }))).toBeUndefined();
		const assigned = contextOf('old');
		assigned.data = other;
		expect(messageText(assigned)).toBeUndefined();
		const changedInPlace = contextOf('4111');
		new Uint8Array(changedInPlace.data).fill(42);
		expect(messageText(changedInPlace)).toBeUndefined();
		expect(new TextDecoder().decode(changedInPlace.data)).toBe('****');
		expect(messageText({ data: other })).toBeUndefined();
	});

	it('ships as a tiny subpath whose only module is the import-free close contract', async () => {
		const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
		expect(pkg.exports['./connection']).toEqual({
			types: './src/connection.d.ts',
			default: './src/connection.js'
		});
		const source = readFileSync(new URL('../src/connection.js', import.meta.url), 'utf8');
		expect(source).not.toMatch(/^\s*import\s/m);
		expect(source).not.toContain('./testing.js');
		// Every module reference in the file, whatever the statement form.
		expect([...source.matchAll(/\bfrom\s+'([^']+)'/g)].map((m) => m[1])).toEqual(['./runtime/utils/close-contract.js']);
		const contract = readFileSync(new URL('../src/runtime/utils/close-contract.js', import.meta.url), 'utf8');
		expect(contract).not.toMatch(/^\s*(import|export\s[^;]*\sfrom)\s/m);
		expect(Object.keys(await import('../src/connection.js')).sort()).toEqual([
			'LEAVE_CLOSE_CODE', 'REVOCATION_CLOSE_CODE', 'REVOCATION_REASONS', 'attribution', 'connectionSessionId', 'mayHoldAfterClose', 'messageText', 'upgradeStartedAt'
		]);
	});
});
