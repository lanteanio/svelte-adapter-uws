import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { connectRealClient } from './helpers/real-runtime.js';
import { RESERVED_UPGRADE_DATA_KEYS } from '../src/runtime/utils/ws-symbols.js';
import { createTestServer } from '../src/testing.js';

beforeAll(() => { expect(buildFixtureOnce('reusedata')).toBe(true); }, 400000);
for (const surface of ['production', 'testing', 'vite']) {
	describe(`reused upgrade data on ${surface}`, () => {
		it.each(['direct', 'spread', 'reserved', 'proto-object', 'proto-null', 'native-methods', 'application-fields'])('opens fresh connection state from a %s return without killing the worker', mode => {
			const env = { ...process.env };
			delete env.VITEST; delete env.VITEST_WORKER_ID; delete env.VITEST_POOL_ID;
			if (env.NODE_ENV === 'test') delete env.NODE_ENV;
			const output = execFileSync(process.execPath, [fileURLToPath(new URL('./helpers/upgrade-user-data-child.mjs', import.meta.url)), surface, mode], {
				env, encoding: 'utf8', timeout: 60000, windowsHide: true
			});
			expect(output).toContain('USER_DATA_COPY_OK');
		}, 65000);
	});
}

it('reserves the native socket methods and keeps ordinary application fields', async () => {
	const fields = {
		pause: 1,
		resume: 'saved',
		isPaused: true,
		getProxiedRemoteAddress: 'address',
		getProxiedRemoteAddressAsText: 'text',
		getProxiedRemotePort: 1234
	};
	let actual;
	const server = await createTestServer({
		handler: {
			upgrade() { return fields; },
			open(ws) {
				const data = ws.getUserData();
				const keys = new Set();
				for (let at = Object.getPrototypeOf(ws); at !== null && at !== Object.prototype; at = Object.getPrototypeOf(at)) {
					for (const key of Object.getOwnPropertyNames(at)) if (key !== 'constructor') keys.add(key);
				}
				actual = {
					keys: [...keys],
					fields: Object.fromEntries(Object.keys(fields).map((key) => [key, data[key]]))
				};
			}
		}
	});
	let client;
	try {
		client = await connectRealClient(server.wsUrl);
		expect(actual.fields).toEqual(fields);
		expect([...RESERVED_UPGRADE_DATA_KEYS].sort()).toEqual([...actual.keys, '__proto__'].sort());
	} finally {
		client?.close();
		await server.close();
	}
}, 60_000);
