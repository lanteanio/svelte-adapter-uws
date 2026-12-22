// Real loopback TCP tests for outbound webhook deliveries against receivers
// that reply 101 Switching Protocols (with or without Connection: upgrade),
// informational 1xx responses, truncated bodies, or silent hangs.

import { createServer } from 'node:net';
import { describe, it, expect, afterEach } from 'vitest';
import {
	deliverWebhook,
	createRetryBudget,
	createWebhookBreaker
} from '../src/plugins/webhooks/server.js';
import { createQueue } from '../src/plugins/queue/server.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/runtime/runtime.js';

/**
 * Start a raw loopback TCP server. `onSocket(socket, index)` scripts each
 * accepted connection. Tracks accepted connection count and peer-socket close
 * promises, and destroys any lingering sockets on close so tests never hang.
 */
async function startTcpReceiver(onSocket) {
	const sockets = new Set();
	const peerClosed = [];
	let connections = 0;

	const server = createServer((socket) => {
		const idx = ++connections;
		sockets.add(socket);
		socket.on('error', () => {});
		let resolveClosed;
		peerClosed.push(new Promise((resolve) => { resolveClosed = resolve; }));
		socket.on('close', () => {
			sockets.delete(socket);
			resolveClosed();
		});
		onSocket(socket, idx);
	});

	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address();
	return {
		port,
		url: `http://127.0.0.1:${port}/hook`,
		get connections() { return connections; },
		peerClosed,
		async close() {
			for (const s of sockets) s.destroy();
			await new Promise((resolve) => server.close(resolve));
		}
	};
}

/** Race a promise against a ceiling so a hung delivery fails loudly. */
function bounded(promise, ms = 2000) {
	if (!promise || typeof promise.then !== 'function') {
		throw new TypeError('bounded expects a promise');
	}
	let timer;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error('delivery remained pending past ' + ms + 'ms')), ms);
		if (timer && timer.unref) timer.unref();
	});
	return Promise.race([promise, timeout]).finally(() => {
		clearTimeout(timer);
	});
}

afterEach(() => {
	resetRuntimeEnv();
});

describe('deliverWebhook protocol upgrade and raw TCP replies', () => {
	it('fails promptly on 101 Switching Protocols with Connection: upgrade, closes the peer socket and clears its timer', async () => {
		const receiver = await startTcpReceiver((socket) => {
			socket.once('data', () => {
				socket.write(
					'HTTP/1.1 101 Switching Protocols\r\n' +
					'Connection: upgrade\r\n' +
					'Upgrade: websocket\r\n' +
					'\r\n' +
					'trailing-upgrade-bytes'
				);
			});
		});

		const armed = new Set();
		let timerSets = 0;
		setRuntimeEnv({
			timers: {
				set(fn, ms, ...args) {
					timerSets++;
					const h = setTimeout(fn, ms, ...args);
					armed.add(h);
					return h;
				},
				clear(h) {
					armed.delete(h);
					clearTimeout(h);
				}
			}
		});

		try {
			const started = Date.now();
			const outcome = await bounded(
				deliverWebhook({
					url: receiver.url,
					urlMode: 'off',
					timeoutMs: 5000,
					retry: { attempts: 1 }
				}, 't', 'e', { n: 1 }),
				2000
			);
			const elapsed = Date.now() - started;

			expect(outcome.ok).toBe(false);
			expect(outcome.attempts).toBe(1);
			expect(outcome.err.message).toContain('HTTP 101');
			expect(elapsed).toBeLessThan(1500);
			expect(timerSets).toBeGreaterThan(0);
			expect(armed.size).toBe(0);
			await bounded(receiver.peerClosed[0], 1000);
		} finally {
			await receiver.close();
		}
	});

	it('retries 101 Switching Protocols up to retry.attempts and respects retry budget', async () => {
		const receiver = await startTcpReceiver((socket) => {
			socket.once('data', () => {
				socket.write(
					'HTTP/1.1 101 Switching Protocols\r\n' +
					'Connection: Upgrade\r\n' +
					'Upgrade: x\r\n\r\n'
				);
			});
		});

		try {
			const retried = await bounded(
				deliverWebhook({
					url: receiver.url,
					urlMode: 'off',
					timeoutMs: 5000,
					retry: { attempts: 3, initialDelayMs: 2, maxDelayMs: 4 }
				}, 't', 'e', {})
			);
			expect(retried.ok).toBe(false);
			expect(retried.attempts).toBe(3);
			expect(receiver.connections).toBe(3);
			await bounded(Promise.all(receiver.peerClosed), 1000);

			const budget = createRetryBudget({ capacity: 1, refillPerSec: 0 });
			const budgeted = await bounded(
				deliverWebhook({
					url: receiver.url,
					urlMode: 'off',
					timeoutMs: 5000,
					retry: { attempts: 4, initialDelayMs: 2, maxDelayMs: 4 }
				}, 't', 'e', {}, { budget, key: 'ep-101' })
			);
			// First attempt + 1 retry token = 2 total attempts before budget exhaustion.
			expect(budgeted.ok).toBe(false);
			expect(budgeted.attempts).toBe(2);
			expect(receiver.connections).toBe(5);
		} finally {
			await receiver.close();
		}
	});

	it('counts 101 Switching Protocols toward circuit breaker ejection and half-open probe failure', async () => {
		const receiver = await startTcpReceiver((socket) => {
			socket.once('data', () => {
				socket.write(
					'HTTP/1.1 101 Switching Protocols\r\n' +
					'Connection: upgrade\r\n' +
					'Upgrade: x\r\n\r\n'
				);
			});
		});

		let mono = 1000;
		setRuntimeEnv({ clock: { monotonic: () => mono } });

		try {
			const breaker = createWebhookBreaker({ failureThreshold: 2, resetMs: 5000 });
			const cfg = {
				url: receiver.url,
				urlMode: 'off',
				timeoutMs: 5000,
				retry: { attempts: 1 }
			};

			const first = await bounded(deliverWebhook(cfg, 't', 'e', {}, { breaker, key: 'k' }));
			expect(first.ok).toBe(false);
			expect(first.attempts).toBe(1);
			expect(breaker.stateOf('k')).toBe('healthy');

			const second = await bounded(deliverWebhook(cfg, 't', 'e', {}, { breaker, key: 'k' }));
			expect(second.ok).toBe(false);
			expect(second.attempts).toBe(1);
			expect(breaker.stateOf('k')).toBe('broken');

			// Ejected: fast-fails with attempts: 0 without touching the TCP socket.
			const blocked = await bounded(deliverWebhook(cfg, 't', 'e', {}, { breaker, key: 'k' }));
			expect(blocked.ok).toBe(false);
			expect(blocked.attempts).toBe(0);
			expect(blocked.err.code).toBe('WEBHOOK_CIRCUIT_OPEN');
			expect(receiver.connections).toBe(2);

			// Advance past resetMs: half-open probe gets 101 and re-opens to 'broken'.
			mono += 6000;
			const probe = await bounded(deliverWebhook(cfg, 't', 'e', {}, { breaker, key: 'k' }));
			expect(probe.ok).toBe(false);
			expect(probe.attempts).toBe(1);
			expect(receiver.connections).toBe(3);
			expect(breaker.stateOf('k')).toBe('broken');
		} finally {
			await receiver.close();
		}
	});

	it('frees a caller maxConcurrent=1 slot so a subsequent delivery completes', async () => {
		const upgradeReceiver = await startTcpReceiver((socket) => {
			socket.once('data', () => {
				socket.write(
					'HTTP/1.1 101 Switching Protocols\r\n' +
					'Connection: upgrade\r\n' +
					'Upgrade: x\r\n\r\n'
				);
			});
		});
		const healthyReceiver = await startTcpReceiver((socket) => {
			socket.once('data', () => {
				socket.end('HTTP/1.1 204 No Content\r\n\r\n');
			});
		});

		try {
			const bulkhead = createQueue({ concurrency: 1 });
			const firstJob = bulkhead.push('slot', () => deliverWebhook({
				url: upgradeReceiver.url,
				urlMode: 'off',
				timeoutMs: 5000,
				retry: { attempts: 1 }
			}, 't', 'first', {}));
			const secondJob = bulkhead.push('slot', () => deliverWebhook({
				url: healthyReceiver.url,
				urlMode: 'off',
				timeoutMs: 5000,
				retry: { attempts: 1 }
			}, 't', 'second', {}));

			const [first, second] = await bounded(Promise.all([firstJob, secondJob]), 2000);
			expect(first.ok).toBe(false);
			expect(first.attempts).toBe(1);
			expect(second).toEqual({ ok: true });
			expect(healthyReceiver.connections).toBe(1);
			expect(bulkhead.size('slot')).toBe(0);
		} finally {
			await upgradeReceiver.close();
			await healthyReceiver.close();
		}
	});

	it('delivers normally when a receiver sends 103 Early Hints before 204 No Content', async () => {
		const receiver = await startTcpReceiver((socket) => {
			socket.once('data', () => {
				socket.end(
					'HTTP/1.1 103 Early Hints\r\nLink: </app.css>; rel=preload\r\n\r\n' +
					'HTTP/1.1 204 No Content\r\n\r\n'
				);
			});
		});

		try {
			const outcome = await bounded(deliverWebhook({
				url: receiver.url,
				urlMode: 'off',
				timeoutMs: 5000,
				retry: { attempts: 1 }
			}, 't', 'e', {}));
			expect(outcome).toEqual({ ok: true });
			await bounded(receiver.peerClosed[0], 1000);
		} finally {
			await receiver.close();
		}
	});

	it('handles normal 204 and 500 responses unchanged', async () => {
		const okReceiver = await startTcpReceiver((socket) => {
			socket.once('data', () => socket.end('HTTP/1.1 204 No Content\r\n\r\n'));
		});
		const errReceiver = await startTcpReceiver((socket) => {
			socket.once('data', () => socket.end('HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\n\r\n'));
		});

		try {
			const okOutcome = await bounded(deliverWebhook({
				url: okReceiver.url,
				urlMode: 'off',
				retry: { attempts: 1 }
			}, 't', 'e', {}));
			expect(okOutcome).toEqual({ ok: true });

			const errOutcome = await bounded(deliverWebhook({
				url: errReceiver.url,
				urlMode: 'off',
				retry: { attempts: 2, initialDelayMs: 2, maxDelayMs: 4 }
			}, 't', 'e', {}));
			expect(errOutcome.ok).toBe(false);
			expect(errOutcome.attempts).toBe(2);
			expect(errOutcome.err.message).toContain('HTTP 500');
		} finally {
			await okReceiver.close();
			await errReceiver.close();
		}
	});

	it('fails promptly on an unsolicited 101 without Connection: upgrade', async () => {
		const receiver = await startTcpReceiver((socket) => {
			socket.once('data', () => {
				socket.write('HTTP/1.1 101 Switching Protocols\r\n\r\n');
			});
		});

		try {
			const outcome = await bounded(deliverWebhook({
				url: receiver.url,
				urlMode: 'off',
				timeoutMs: 5000,
				retry: { attempts: 1 }
			}, 't', 'e', {}));
			expect(outcome.ok).toBe(false);
			expect(outcome.attempts).toBe(1);
			expect(outcome.err.message).toContain('HTTP 101');
			await bounded(receiver.peerClosed[0], 1000);
		} finally {
			await receiver.close();
		}
	});

	it('settles on headers and closes the peer socket when 200 OK has an incomplete body', async () => {
		const receiver = await startTcpReceiver((socket) => {
			socket.once('data', () => {
				socket.write('HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\npart');
			});
		});

		try {
			const outcome = await bounded(deliverWebhook({
				url: receiver.url,
				urlMode: 'off',
				timeoutMs: 5000,
				retry: { attempts: 1 }
			}, 't', 'e', {}));
			expect(outcome).toEqual({ ok: true });
			await bounded(receiver.peerClosed[0], 1000);
		} finally {
			await receiver.close();
		}
	});

	it('still enforces timeoutMs when a receiver accepts the socket and never replies', async () => {
		const receiver = await startTcpReceiver((socket) => {
			socket.resume();
		});

		try {
			const started = Date.now();
			const outcome = await bounded(deliverWebhook({
				url: receiver.url,
				urlMode: 'off',
				timeoutMs: 120,
				retry: { attempts: 1 }
			}, 't', 'e', {}), 2000);
			const elapsed = Date.now() - started;

			expect(outcome.ok).toBe(false);
			expect(outcome.attempts).toBe(1);
			expect(outcome.err.message).toContain('timeout');
			expect(elapsed).toBeGreaterThanOrEqual(60);
			expect(receiver.connections).toBe(1);
			expect(receiver.peerClosed).toHaveLength(1);
			await bounded(receiver.peerClosed[0], 1000);
		} finally {
			await receiver.close();
		}
	});

	it('fails promptly when a receiver closes the TCP socket without an HTTP response or sends 103 then 101', async () => {
		const eofReceiver = await startTcpReceiver((socket) => {
			socket.once('data', () => socket.end());
		});
		const infoThenUpgrade = await startTcpReceiver((socket) => {
			socket.once('data', () => {
				socket.write(
					'HTTP/1.1 103 Early Hints\r\nLink: </app.css>; rel=preload\r\n\r\n' +
					'HTTP/1.1 101 Switching Protocols\r\nConnection: upgrade\r\nUpgrade: x\r\n\r\n'
				);
			});
		});

		try {
			const eofOutcome = await bounded(deliverWebhook({
				url: eofReceiver.url,
				urlMode: 'off',
				timeoutMs: 5000,
				retry: { attempts: 1 }
			}, 't', 'e', {}));
			expect(eofOutcome.ok).toBe(false);
			expect(eofOutcome.attempts).toBe(1);
			expect(eofReceiver.peerClosed).toHaveLength(1);
			await bounded(eofReceiver.peerClosed[0], 1000);

			const upgradeOutcome = await bounded(deliverWebhook({
				url: infoThenUpgrade.url,
				urlMode: 'off',
				timeoutMs: 5000,
				retry: { attempts: 1 }
			}, 't', 'e', {}));
			expect(upgradeOutcome.ok).toBe(false);
			expect(upgradeOutcome.attempts).toBe(1);
			expect(upgradeOutcome.err.message).toContain('HTTP 101');
			expect(infoThenUpgrade.peerClosed).toHaveLength(1);
			await bounded(infoThenUpgrade.peerClosed[0], 1000);
		} finally {
			await eofReceiver.close();
			await infoThenUpgrade.close();
		}
	});

	it('leaves no timer armed when doRequest throws synchronously on a user name it cannot decode', async () => {
		const receiver = await startTcpReceiver((socket) => {
			socket.once('data', () => socket.end('HTTP/1.1 204 No Content\r\n\r\n'));
		});

		const armed = new Set();
		setRuntimeEnv({
			timers: {
				set(fn, ms, ...args) {
					const h = setTimeout(fn, ms, ...args);
					armed.add(h);
					return h;
				},
				clear(h) {
					armed.delete(h);
					clearTimeout(h);
				}
			}
		});

		try {
			const outcome = await bounded(deliverWebhook({
				url: receiver.url.replace('://', '://%zz@'),
				urlMode: 'off',
				timeoutMs: 50,
				retry: { attempts: 1 }
			}, 't', 'e', {}));

			expect(outcome.ok).toBe(false);
			expect(outcome.attempts).toBe(1);
			expect(outcome.err.name).toBe('URIError');
			expect(armed.size).toBe(0);
			// Let the timeout window pass to confirm no unguarded timer fires later.
			await new Promise((resolve) => setTimeout(resolve, 80));
		} finally {
			await receiver.close();
		}
	});
});
