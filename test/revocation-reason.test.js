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

	it('says what the bundled client does with an unregistered reason', { timeout: 30_000 }, async () => {
		const { noteRevocationReason } = await fresh();
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		noteRevocationReason(4403, 'device_lost');
		expect(warn).toHaveBeenCalledTimes(1);
		const text = String(warn.mock.calls[0][0]);
		// A token-shaped reason reaches `revoked` as sent; only other text is a
		// plain refusal. The warning must not claim the opposite.
		expect(text).toContain('through `revoked` exactly as sent');
		expect(text).toContain('reads any other text as a plain refusal');
		expect(text).not.toContain('clients read the close as a plain refusal');
		expect(text).not.toContain('device_lost');
		for (const token of ['session_revoked', 'user_banned', 'tenant_suspended', 'replaced', 'policy']) expect(text).toContain(token);
	});

	it('is reached through the simulator socket end()', { timeout: 30_000 }, async () => {
		vi.resetModules();
		const { runSim } = await import('../src/sim.js');
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const result = await runSim({
			handler: { open(ws) { ws.end(4403, 'device_lost'); } },
			async scenario(api) {
				api.connect();
				await api.advance();
			}
		});
		expect(result.schedulerUncaught).toEqual([]);
		const advised = warn.mock.calls.filter((call) => String(call[0]).includes(ADVISORY));
		expect(advised).toHaveLength(1);
		expect(String(advised[0][0])).not.toContain('device_lost');
	});

	it('leaves a close the simulated client starts alone', { timeout: 30_000 }, async () => {
		vi.resetModules();
		const { runSim } = await import('../src/sim.js');
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const advised = () => warn.mock.calls.filter((call) => String(call[0]).includes(ADVISORY)).length;
		const codes = [];
		let afterClientClose = -1;
		await runSim({
			handler: {
				close(ws, { code }) { codes.push(code); },
				message(ws) { ws.end(4403, 'device_lost'); }
			},
			async scenario(api) {
				// The client's own 4403 is not the application revoking anyone.
				const first = api.connect();
				await api.advance();
				first.close(4403, 'device_lost');
				await api.advance();
				afterClientClose = advised();
				// And the once-per-process advisory is still there for the server's.
				const second = api.connect();
				await api.advance();
				second.send({ type: 'go' });
				await api.advance();
			}
		});
		expect(codes).toEqual([4403, 4403]);
		expect(afterClientClose, 'advisories after the client closed').toBe(0);
		expect(advised()).toBe(1);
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
