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
});
