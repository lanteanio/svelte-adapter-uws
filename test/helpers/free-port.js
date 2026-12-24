import { createServer } from 'node:net';

// A child process binds the port later than it is chosen here. A port from
// listen(0) can be gone by then, because the system hands it to the next program
// that asks for any port. This range lies below the default dynamic range of
// Linux, Windows and macOS, and every Vitest worker counts through a part of its
// own. The pool ids start at 1 in every Vitest process, so its process id, the
// parent of the worker, keeps suites that run side by side apart.
const FIRST = 20000;
const PARTS = 64;
const PART_SIZE = Math.floor((32768 - FIRST) / PARTS);

const start = FIRST + ((Number(process.env.VITEST_POOL_ID ?? process.pid) + process.ppid) % PARTS) * PART_SIZE;
let next = Math.floor(Math.random() * PART_SIZE);

const bindable = (port) => new Promise((resolve, reject) => {
	const probe = createServer();
	probe.once('error', (error) => {
		// EACCES is a range that Windows reserves for Hyper-V.
		if (error.code === 'EADDRINUSE' || error.code === 'EACCES') resolve(false);
		else reject(error);
	});
	probe.listen({ port, host: '127.0.0.1', exclusive: true }, () => probe.close(() => resolve(true)));
});

/** @returns {Promise<number>} an unused loopback port for a listener that starts later */
export async function freePort() {
	for (let tried = 0; tried < PART_SIZE; tried++) {
		const port = start + next;
		next = (next + 1) % PART_SIZE;
		if (await bindable(port)) return port;
	}
	throw new Error(`No free loopback port from ${start} to ${start + PART_SIZE - 1}`);
}
