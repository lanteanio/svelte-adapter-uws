// Fixture handler for the metrics of a real cluster: every connection can read
// the document, count a fraction on an application counter, and end its worker.

import { pathToFileURL } from 'node:url';
import { threadId } from 'node:worker_threads';

let spent;

export function init({ platform }) {
	spent = platform.metrics.counter('app_spent_total', 'Fractions of a second');
}

export async function message(ws, { data, platform }) {
	const msg = JSON.parse(Buffer.from(data).toString());
	if (msg.type === 'spend') spent.inc(msg.value);
	if (msg.type === 'scrape') platform.send(ws, 'probe', 'document', { threadId, text: await platform.metricsSnapshot() });
	if (msg.type === 'fatal') {
		const { fatal } = await import(pathToFileURL(process.cwd() + '/build-cluster-metrics/utils/assertions.js').href);
		fatal(false, 'test.last-words');
	}
}
