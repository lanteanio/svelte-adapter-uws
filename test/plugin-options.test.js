import { spawnSync } from 'node:child_process';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createPresence, createPresenceWireCodec } from '../src/plugins/presence/server.js';
import { createCursor, createCursorWireCodec } from '../src/plugins/cursor/server.js';
import { createGroup } from '../src/plugins/groups/server.js';
import { createReplay } from '../src/plugins/replay/server.js';
import { createRateLimit } from '../src/plugins/ratelimit/server.js';
import { mockWs, mockPlatform } from './_helpers.js';

const OVER_TIMER_CEILING = 0x7fffffff + 1;

afterEach(() => {
	vi.restoreAllMocks();
});

/** Every console.warn line the call printed. */
function warnings(fn) {
	const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
	fn();
	const lines = spy.mock.calls.map((c) => String(c[0]));
	spy.mockRestore();
	return lines;
}

describe('refused option and identity values', () => {
	it('keeps the option name and value kind without formatting the value', () => {
		const privateValue = 'private-example@example.test';
		const opaque = { toJSON: () => { throw new Error(privateValue); }, toString: () => { throw new Error(privateValue); } };
		for (const [factory, kind] of [
			[() => createPresence({ binary: privateValue }), 'a string'],
			[() => createPresence({ transient: [opaque] }), 'an object'],
			[() => createGroup('test', { meta: new URL('https://example.test/' + privateValue) }), 'an object'],
			[() => createReplay({ size: privateValue }), 'a string'],
			[() => createRateLimit({ points: 2, interval: 1000, keyBy: () => opaque }).consume(mockWs({})), 'an object']
		]) {
			expect(factory).toThrow('got ' + kind);
			expect(factory).not.toThrow(privateValue);
		}
		expect(() => createPresence({ heartbeat: 2147484660 })).toThrow(/no greater than 2147483647.*got a number/);
		expect(() => createPresence({ heartbeat: 2147484660 })).not.toThrow('2147484660');
	});
});

describe('plugin options: unknown keys', () => {
	it('suggests corrections in plain Node without a bundler environment', () => {
		const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `
			import { createPresence } from './src/plugins/presence/server.js';
			if (import.meta.env !== undefined) throw new Error('Expected plain Node');
			createPresence({ heartbaet: 1000 });
		`], { encoding: 'utf8' });
		expect(result.status, result.stderr).toBe(0);
		expect(result.stderr).toContain("heartbaet (did you mean 'heartbeat'?)");
	});

	it('warns once per factory with the closest documented key', () => {
		const lines = warnings(() => createPresence({ heartbaet: 1000, topicthrottle: 5 }));
		const unknown = lines.filter((l) => l.includes('unknown createPresence option(s)'));
		expect(unknown).toHaveLength(1);
		expect(unknown[0]).toContain("heartbaet (did you mean 'heartbeat'?)");
		expect(unknown[0]).toContain("topicthrottle (did you mean 'topicThrottle'?)");
		expect(unknown[0]).toContain('PresenceOptions');
	});

	it('does not repeat the warning for the same set of keys', () => {
		const first = warnings(() => createGroup('g-unknown-1', { maxMember: 3 }));
		const second = warnings(() => createGroup('g-unknown-2', { maxMember: 3 }));
		expect(first.filter((l) => l.includes("maxMember (did you mean 'maxMembers'?)"))).toHaveLength(1);
		expect(second.filter((l) => l.includes('unknown createGroup option(s)'))).toHaveLength(0);
	});

	it('names an unknown key inside the cursor viewport and backpressure sections', () => {
		const lines = warnings(() => createCursor({
			viewport: { enabled: true, paddin: 128 },
			backpressure: { enabled: true, maxBuffered: 1024 }
		}));
		const unknown = lines.filter((l) => l.includes('unknown createCursor option(s)'));
		expect(unknown).toHaveLength(1);
		expect(unknown[0]).toContain("viewport.paddin (did you mean 'viewport.padding'?)");
		expect(unknown[0]).toContain('backpressure.maxBuffered');
	});

	it('covers ratelimit and replay', () => {
		const rl = warnings(() => createRateLimit({ points: 1, interval: 1000, blockDuraton: 5 }));
		expect(rl.join('\n')).toContain("blockDuraton (did you mean 'blockDuration'?)");
		const rp = warnings(() => createReplay({ sizee: 10 }));
		expect(rp.join('\n')).toContain("sizee (did you mean 'size'?)");
	});

	it('still warns about an unknown key whose value is null', () => {
		const lines = warnings(() => createReplay({ maxTopic: null }));
		expect(lines.some((line) => line.includes("maxTopic (did you mean 'maxTopics'?)"))).toBe(true);
	});

	it('stays silent for documented keys', () => {
		const lines = warnings(() => {
			createCursor({ throttle: 8, topicThrottle: 8, viewport: { enabled: true, padding: 0, cell: 64 } });
			createReplay({ size: 10, maxTopics: 5 });
		});
		expect(lines.filter((l) => l.includes('unknown'))).toEqual([]);
	});
});

describe('plugin options: null means not set', () => {
	it('ratelimit takes the defaults for blockDuration, keyBy, tenant and budget', () => {
		const rl = createRateLimit({ points: 1, interval: 60_000, blockDuration: null, keyBy: null, tenant: null, budget: null });
		const a = mockWs({ remoteAddress: '1.1.1.1' });
		const b = mockWs({ remoteAddress: '1.1.1.1' });
		expect(rl.consume(a).allowed).toBe(true);
		// keyBy 'ip' (the default): a second socket from the same address shares the bucket.
		expect(rl.consume(b).allowed).toBe(false);
	});

	it('replay takes the defaults for size and maxTopics', () => {
		const replay = createReplay({ size: null, maxTopics: null });
		const platform = mockPlatform();
		for (let i = 0; i < 1001; i++) replay.publish(platform, 't', 'e', i);
		// Default size 1000: the oldest of 1001 messages is gone.
		expect(replay.since('t', 0)).toHaveLength(1000);
	});

	it('presence takes the defaults for clientUpdateFields, transient, select and binary', () => {
		expect(() => createPresence({ clientUpdateFields: null, transient: null, select: null, binary: null, heartbeat: null })).not.toThrow();
		expect(createPresenceWireCodec({ binary: null })).not.toBeNull();
	});

	it('cursor takes the defaults for position, viewport and backpressure', () => {
		expect(() => createCursor({ position: null, viewport: null, backpressure: null, minMove: null })).not.toThrow();
		expect(createCursorWireCodec({ binary: null, dictionary: null })).not.toBeNull();
	});

	it('the wire codec factories take null as not set', () => {
		expect(createPresenceWireCodec(null)).not.toBeNull();
		expect(createCursorWireCodec(null)).not.toBeNull();
	});

	it('groups takes the default for meta', () => {
		const g = createGroup('g-null-meta', { meta: null });
		expect(g.meta).toEqual({});
	});
});

describe('plugin options: values that cannot be honored are refused', () => {
	it('presence binary must be a boolean', () => {
		expect(() => createPresence({ binary: 'false' })).toThrow(/presence: binary must be true or false/);
		expect(() => createPresenceWireCodec({ binary: 0 })).toThrow(/presence: binary must be true or false/);
		expect(createPresenceWireCodec({ binary: false })).toBeNull();
	});

	it('cursor binary and dictionary must be booleans', () => {
		expect(() => createCursor({ binary: 'false' })).toThrow(/cursor: binary must be true or false/);
		expect(() => createCursor({ dictionary: 'false' })).toThrow(/cursor: dictionary must be true or false/);
		expect(() => createCursorWireCodec({ dictionary: 0 })).toThrow(/cursor: dictionary must be true or false/);
		expect(createCursorWireCodec({ binary: false })).toBeNull();
	});

	it('cursor viewport.enabled and backpressure.enabled must be booleans', () => {
		expect(() => createCursor({ viewport: { enabled: 'true' } })).toThrow(/cursor: viewport.enabled must be true or false/);
		expect(() => createCursor({ backpressure: { enabled: 1 } })).toThrow(/cursor: backpressure.enabled must be true or false/);
	});

	it('presence transient must be an array of strings', () => {
		expect(() => createPresence({ transient: ['typing', 1] })).toThrow(/presence: transient entries must be field-name strings/);
		expect(() => createPresence({ transient: 'typing' })).toThrow(/presence: transient must be an array of field names/);
		expect(() => createPresence({ transient: ['typing'] })).not.toThrow();
	});

	it('presence clientUpdateFields entries must be strings', () => {
		expect(() => createPresence({ clientUpdateFields: ['status', 7] })).toThrow(/presence: clientUpdateFields entries must be field-name strings/);
		expect(() => createPresence({ clientUpdateFields: 'status' })).toThrow(/presence: clientUpdateFields must be an array of field names/);
	});

	it('presence select must be a function at construction', () => {
		expect(() => createPresence({ select: 'id' })).toThrow('presence: select must be a function');
		expect(() => createPresence({ select: false })).toThrow('presence: select must be a function');
	});

	it('timer options stop at the 32-bit timer ceiling', () => {
		expect(() => createPresence({ heartbeat: OVER_TIMER_CEILING })).toThrow(/presence: heartbeat must be no greater than 2147483647/);
		expect(() => createPresence({ topicThrottle: OVER_TIMER_CEILING })).toThrow(/presence: topicThrottle must be no greater than 2147483647/);
		expect(() => createCursor({ throttle: OVER_TIMER_CEILING })).toThrow(/cursor: throttle must be no greater than 2147483647/);
		expect(() => createCursor({ topicThrottle: OVER_TIMER_CEILING })).toThrow(/cursor: topicThrottle must be no greater than 2147483647/);
		expect(() => createPresence({ heartbeat: 0x7fffffff, topicThrottle: 0x7fffffff })).not.toThrow();
		expect(() => createCursor({ throttle: 0x7fffffff, topicThrottle: 0x7fffffff })).not.toThrow();
	});

	it('groups meta must be a plain object', () => {
		for (const bad of ['chess', ['chess'], 5, false, '', new Map([['game', 'chess']]), new Date(0)]) {
			expect(() => createGroup('g-bad-meta', { meta: bad })).toThrow(/group: meta must be a plain object/);
		}
		expect(createGroup('g-good-meta', { meta: { game: 'chess' } }).meta).toEqual({ game: 'chess' });
		expect(createGroup('g-null-proto-meta', { meta: Object.assign(Object.create(null), { game: 'go' }) }).meta).toEqual({ game: 'go' });
	});
});

describe('ratelimit keyBy results', () => {
	it('limits a numeric key and its string form together', () => {
		let next = 42;
		const rl = createRateLimit({ points: 1, interval: 60_000, keyBy: () => next });
		expect(rl.consume(mockWs()).allowed).toBe(true);
		next = '42';
		expect(rl.consume(mockWs()).allowed).toBe(false);
	});

	it('limits a numeric key and its string form together under a tenant resolver too', () => {
		let next = 7;
		const rl = createRateLimit({ points: 1, interval: 60_000, keyBy: () => next, tenant: () => null });
		expect(rl.consume(mockWs()).allowed).toBe(true);
		next = '7';
		expect(rl.consume(mockWs()).allowed).toBe(false);
	});

	it('puts undefined and null keys in one bucket, apart from the strings', () => {
		let next;
		const rl = createRateLimit({ points: 1, interval: 60_000, keyBy: () => next });
		next = undefined;
		expect(rl.consume(mockWs()).allowed).toBe(true);
		next = null;
		expect(rl.consume(mockWs()).allowed, 'null shares the no-key bucket').toBe(false);
		next = 'undefined';
		expect(rl.consume(mockWs()).allowed, 'the string is its own key').toBe(true);
		next = 'null';
		expect(rl.consume(mockWs()).allowed).toBe(true);
	});

	it('refuses a symbol key', () => {
		const rl = createRateLimit({ points: 1, interval: 60_000, keyBy: () => Symbol('k') });
		expect(() => rl.consume(mockWs())).toThrow(/keyBy must return a string/);
	});

	it('refuses an object key instead of giving every call a fresh bucket', () => {
		const rl = createRateLimit({ points: 1, interval: 60_000, keyBy: () => ({ user: 'u1', ip: '1.1.1.1' }) });
		expect(() => rl.consume(mockWs())).toThrow(/ratelimit: keyBy must return a string \(or a number\)/);
	});

	it('refuses an object key under an explicit tenant resolver too', () => {
		const rl = createRateLimit({ points: 1, interval: 60_000, keyBy: () => ({}), tenant: () => 't1' });
		expect(() => rl.consume(mockWs())).toThrow(/keyBy must return a string/);
	});
});
