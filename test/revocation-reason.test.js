import { describe, it, expect, vi, afterEach } from 'vitest';

/** A fresh copy of the warning module and of the close guard that calls it. */
async function fresh() {
	vi.resetModules();
	const reason = await import('../src/runtime/utils/revocation-reason.js');
	const frame = await import('../src/runtime/utils/close-frame.js');
	return { ...reason, ...frame };
}

const ADVISORY = 'the reason is not a registered revocation token';

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

describe('revocation reason warning', () => {
	it('warns once when a 4403 carries anything but a registered token, without printing it', { timeout: 30_000 }, async () => {
		const { noteRevocationReason } = await fresh();
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		noteRevocationReason(4403, 'session_revoked');
		noteRevocationReason(4403, undefined);
		noteRevocationReason(4401, 'Unauthorized: jane@example.com');
		noteRevocationReason(1000, 'bye');
		expect(warn).not.toHaveBeenCalled();
		noteRevocationReason(4403, 'banned: jane@example.com');
		noteRevocationReason(4403, 'again');
		expect(warn).toHaveBeenCalledTimes(1);
		expect(String(warn.mock.calls[0][0])).toContain(ADVISORY);
		expect(String(warn.mock.calls[0][0])).not.toContain('jane');
	});

	it('reads a reason given as bytes', { timeout: 30_000 }, async () => {
		const { noteRevocationReason } = await fresh();
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		noteRevocationReason(4403, new TextEncoder().encode('user_banned'));
		expect(warn).not.toHaveBeenCalled();
		noteRevocationReason(4403, new TextEncoder().encode('free text'));
		expect(warn).toHaveBeenCalledTimes(1);
	});

	it('stays silent in production', { timeout: 30_000 }, async () => {
		vi.stubEnv('NODE_ENV', 'production');
		const { noteRevocationReason } = await fresh();
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		noteRevocationReason(4403, 'free text');
		expect(warn).not.toHaveBeenCalled();
	});

	it('is reached through a guarded socket end()', { timeout: 30_000 }, async () => {
		const { guardCloseFrames } = await fresh();
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const sent = [];
		const ws = Object.create({ end(code, reason) { sent.push([code, reason]); } });
		guardCloseFrames(ws);
		ws.end(4403, 'not a token');
		expect(sent).toEqual([[4403, 'not a token']]);
		expect(warn).toHaveBeenCalledTimes(1);
	});
	/** A guarded fake socket and the warning spy, on fresh modules. */
	async function guarded() {
		const { guardCloseFrames } = await fresh();
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const ws = Object.create({ end() {} });
		guardCloseFrames(ws);
		return { ws, warn };
	}

	/** `text` as UTF-8 bytes in a buffer of the given kind. */
	function utf8In(text, shared) {
		const bytes = new TextEncoder().encode(text);
		const buffer = shared ? new SharedArrayBuffer(bytes.length) : new ArrayBuffer(bytes.length);
		new Uint8Array(buffer).set(bytes);
		return buffer;
	}

	const views = [
		['a string', (text) => text],
		['a Buffer', (text) => Buffer.from(text)],
		['a Uint16Array', (text) => new Uint16Array(utf8In(text))],
		['a DataView', (text) => new DataView(utf8In(text))],
		['a SharedArrayBuffer', (text) => utf8In(text, true)],
		['a view over a SharedArrayBuffer', (text) => new Uint8Array(utf8In(text, true))]
	];

	for (const [label, make] of views) {
		it('reads the bytes the close sends from ' + label, { timeout: 30_000 }, async () => {
			const registered = await guarded();
			registered.ws.end(4403, make('policy'));
			expect(registered.warn, 'a registered token is silent').not.toHaveBeenCalled();
			const free = await guarded();
			free.ws.end(4403, make('free text!')); // an even byte count, for the Uint16Array
			expect(free.warn, 'free text warns').toHaveBeenCalledTimes(1);
		});
	}
});
