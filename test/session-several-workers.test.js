// The in-memory session store keeps its entries in the memory of one worker.
// When several workers serve requests it refuses to start, unless it is told
// that one store in each worker is what the application wants.

import { describe, it, expect } from 'vitest';
import { Worker } from 'node:worker_threads';

/**
 * Create a store inside a worker thread that was started the way the runtime
 * starts its workers: with the topology in `workerData`.
 *
 * @param {Record<string, unknown>} topology
 * @param {Record<string, unknown>} options
 * @returns {Promise<{ created: boolean, message?: string, deleted?: boolean }>}
 */
function createIn(topology, options) {
	return new Promise((resolve, reject) => {
		const worker = new Worker(new URL('./helpers/session-worker.mjs', import.meta.url), { workerData: { ...topology, options } });
		worker.once('message', resolve);
		worker.once('error', reject);
	});
}

const several = [
	{ role: 'io', totalWorkers: 2, ioWorkers: 2 },
	{ role: 'io', totalWorkers: 4, ioWorkers: 3 },
	{ role: 'compute', totalWorkers: 4, ioWorkers: 3 }
];

describe('createSession in a worker thread', () => {
	it.each(several)('throws at creation in $role worker of $ioWorkers that serve requests', async (topology) => {
		const result = await createIn(topology, { ttl: 1000 });
		expect(result.created).toBe(false);
		expect(result.message).toContain('per-worker');
		expect(result.message).toContain('createDistributedSession');
		expect(result.message).toContain('perWorker: true');
	});

	it.each(several)('keeps one store in $role worker of $ioWorkers with perWorker: true', async (topology) => {
		expect(await createIn(topology, { ttl: 1000, perWorker: true })).toEqual({ created: true, deleted: true });
	});

	it.each([
		['a single worker', { role: 'io', totalWorkers: 1, ioWorkers: 1 }],
		['one serving worker beside compute workers', { role: 'io', totalWorkers: 3, ioWorkers: 1 }],
		['a compute worker beside one serving worker', { role: 'compute', totalWorkers: 3, ioWorkers: 1 }],
		['a thread of the application', {}]
	])('works as before in %s', async (_name, topology) => {
		expect(await createIn(topology, { ttl: 1000 })).toEqual({ created: true, deleted: true });
	});

	it('refuses a perWorker that is not a boolean', async () => {
		const result = await createIn({}, { ttl: 1000, perWorker: 'yes' });
		expect(result).toEqual({ created: false, message: 'session: perWorker must be a boolean' });
	});
});
