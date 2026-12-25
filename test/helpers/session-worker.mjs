// Creates a session store in this worker thread with the options the test
// passed, and reports whether that worked.
import { parentPort, workerData } from 'node:worker_threads';
import { createSession } from '../../src/plugins/session/server.js';

try {
	const sessions = createSession(workerData.options);
	sessions.set('token', { userId: 1 });
	parentPort.postMessage({ created: true, deleted: sessions.delete('token') });
} catch (error) {
	parentPort.postMessage({ created: false, message: error.message });
}
