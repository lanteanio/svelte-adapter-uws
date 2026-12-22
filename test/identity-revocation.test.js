import { describe, expect, it, vi } from 'vitest';
import { createRevocation, features, RevocationError } from 'svelte-adapter-uws/plugins/revocation';
import * as runtime from '../src/runtime/runtime.js';

const key = value => value;
const socket = value => ({ getUserData: () => value, end: vi.fn() });
/** A connection of `id` whose upgrade request arrived at `startedAt`. */
const upgraded = (id, startedAt) => socket({ id, [Symbol.for('adapter-uws.ws.upgrade-started')]: startedAt });

describe('local identity revocation', () => {
	it('expires marks in deadline order, refreshes them and refuses overflow with a bounded token', () => {
		let now = 0;
		const clock = vi.spyOn(runtime, 'monotonicNow').mockImplementation(() => now);
		try {
			const r = createRevocation({ key, windowMs: 10, maxRecent: 2 });
			const live = socket('unrelated');
			expect(r.hooks.open(live)).toBe(true);
			r.revoke('A', { reason: 'replaced' });
			now = 2;
			r.revoke('B');
			now = 3;
			r.revoke('A', { reason: 'tenant_suspended' });
			now = 4;
			r.revoke('overflow');
			for (const [id, reason] of [['overflow', 'policy'], ['unrelated', 'policy'], ['A', 'tenant_suspended']]) {
				const late = socket(id);
				expect(r.hooks.open(late)).toBe(false);
				expect(late.end).toHaveBeenCalledWith(4403, reason);
			}
			expect(r.hooks.open(socket(undefined))).toBe(true);
			expect(live.end).not.toHaveBeenCalled();
			now = 12;
			r.revoke('new', { reason: 'replaced' });
			const newArrival = socket('new');
			expect(r.hooks.open(newArrival)).toBe(false);
			expect(newArrival.end).toHaveBeenCalledWith(4403, 'replaced');
			now = 14;
			for (const id of ['A', 'B', 'overflow', 'unrelated']) expect(r.hooks.open(socket(id))).toBe(true);
		} finally { clock.mockRestore(); }
	});

	it('refuses only upgrades that were in flight, also for a revocation that no longer fit', () => {
		let now = 5;
		const clocks = ['monotonicNow', 'processMonotonicNow'].map((name) => vi.spyOn(runtime, name).mockImplementation(() => now));
		try {
			const r = createRevocation({ key: (data) => data.id, windowMs: 10, maxRecent: 1 });
			const answers = (id, startedAt) => {
				const ws = upgraded(id, startedAt);
				return r.hooks.open(ws) || ws.end.mock.calls[0][1];
			};
			r.revoke('A', { reason: 'user_banned' });
			expect([4, 5, 5.1].map((at) => answers('A', at))).toEqual(['user_banned', 'user_banned', true]);
			expect(answers('B', 4)).toBe(true);
			now = 7;
			r.revoke('overflow');
			expect([5, 7, 7.1].map((at) => answers('B', at))).toEqual(['policy', 'policy', true]);
			expect([5, 6, 8].map((at) => answers('A', at))).toEqual(['user_banned', 'policy', true]);
			now = 9;
			r.revoke('A', { reason: 'replaced' });
			expect([6, 8, 9.1].map((at) => answers('A', at))).toEqual(['replaced', 'replaced', true]);
			now = 17;
			expect([answers('B', 7), answers('A', 9)]).toEqual([true, 'replaced']);
		} finally { for (const clock of clocks) clock.mockRestore(); }
	});

	it('rejects invalid arguments and selectors with fixed codes and observes rejected promises', async () => {
		expect(features.identityRevocation).toBe(true);
		for (const input of [{}, { key, windowMs: 0 }, { key, maxRecent: -1 }, { key, releaseHeld: false }]) {
			expect(() => createRevocation(input)).toThrowError(expect.objectContaining({ code: 'invalid_options' }));
		}
		const r = createRevocation({ key });
		expect(() => r.revoke('x'.repeat(257))).toThrowError(expect.objectContaining({ code: 'invalid_identity' }));
		expect(() => r.revoke('ok', { reason: 'private-value' })).toThrowError(expect.objectContaining({ code: 'invalid_reason' }));
		for (const selector of [() => 5, () => 'é'.repeat(129), () => { throw Error('private-value'); }, () => Promise.reject(Error('private-value'))]) {
			const ws = socket('private-value');
			expect(createRevocation({ key: selector }).hooks.open(ws)).toBe(false);
			expect(ws.end).toHaveBeenCalledWith(4403, 'policy');
		}
		await Promise.resolve();
	});

	it('returns false when the registration refusal cannot close an already-ended socket', () => {
		const ws = {
			getUserData() { throw new Error('socket already closed'); },
			end: vi.fn(() => { throw new Error('socket already closed'); })
		};
		expect(createRevocation({ key }).hooks.open(ws)).toBe(false);
		expect(ws.end).toHaveBeenCalledExactlyOnceWith(4403, 'policy');
	});

	it('keeps the first identity when its socket is opened twice', () => {
		const r = createRevocation({ key });
		const ws = socket('first');
		r.hooks.open(ws);
		ws.getUserData = () => 'second';
		expect(r.hooks.open(ws)).toBe(true);
		expect(r.revoke('second')).toBe(0);
		expect(r.revoke('first')).toBe(1);
	});

	it('restores a failed close after a nested revoke closed the final sibling', () => {
		const r = createRevocation({ key });
		const first = socket('same');
		const second = socket('same');
		r.hooks.open(first);
		r.hooks.open(second);
		first.end.mockImplementationOnce(() => {
			expect(r.revoke('same')).toBe(1);
			throw Error('fixture close failed');
		});
		expect(() => r.revoke('same')).toThrowError(expect.objectContaining({ code: 'close_failed' }));
		expect(r.revoke('same')).toBe(1);
		expect(first.end).toHaveBeenCalledTimes(2);
		expect(second.end).toHaveBeenCalledTimes(1);
	});

	it('attempts every close and the hold callback and allows retry after an individual send failed', () => {
		const releaseHeld = vi.fn();
		const r = createRevocation({ key, releaseHeld });
		const failed = socket('member');
		const succeeds = socket('member');
		failed.end.mockImplementationOnce(() => { throw Error('private-value'); });
		succeeds.end.mockImplementation(() => r.hooks.close(succeeds));
		r.hooks.open(failed);
		r.hooks.open(succeeds);
		expect(() => r.revoke('member')).toThrowError(expect.objectContaining({ code: 'close_failed' }));
		expect(succeeds.end).toHaveBeenCalledTimes(1);
		expect(releaseHeld).toHaveBeenCalledWith('member');
		expect(r.revoke('member')).toBe(1);
		r.hooks.close(failed);
		expect(r.revoke('member')).toBe(0);
		const throws = createRevocation({ key, releaseHeld: () => { throw Error('private-value'); } });
		expect(() => throws.revoke('member')).toThrow(RevocationError);
		expect(throws.hooks.open(socket('member'))).toBe(false);
	});
});
