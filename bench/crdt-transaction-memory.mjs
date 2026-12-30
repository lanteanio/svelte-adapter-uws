// Local construction only. Each row runs in a fresh process so one large
// temporary allocation cannot set the resident high water mark for later rows.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as Y from 'yjs';
import { createCrdtChannel } from 'svelte-adapter-uws/plugins/crdt/channel';
import { createCrdtAuthority } from 'svelte-adapter-uws/plugins/crdt/replica';

const cases = [];
for (const writes of [500, 1000, 2000, 4000]) {
	for (const source of ['Y.Doc', 'channel']) {
		for (const gc of [true, false]) {
			for (const batch of [writes, 100]) cases.push({ source, gc, writes, batch });
		}
	}
}

if (process.argv[2] === undefined) {
	const rows = cases.map((example, index) => {
		const output = execFileSync(process.execPath, [
			'--expose-gc', '--max-old-space-size=256', fileURLToPath(import.meta.url), String(index)
		], { encoding: 'utf8', timeout: 15_000 });
		return { ...example, ...JSON.parse(output) };
	});
	console.table(rows);
} else {
	const { source, gc, writes, batch } = cases[Number(process.argv[2])];
	const options = gc ? {} : { gc: false };
	const authority = createCrdtAuthority();
	await authority.acquire('record');
	const initial = authority.stateVector('record');
	let requests = 0;
	const transport = {
		async sync(sv) {
			requests++;
			return { ...authority.answerSync('record', sv, false), sv: authority.stateVector('record') };
		},
		sendUpdate(bytes) {
			requests++;
			assert.ok(authority.admitUpdate('record', bytes).ok);
		}
	};
	const raw = source === 'Y.Doc';
	const doc = raw ? new Y.Doc(options) : createCrdtChannel({ ...options, transport });
	const map = raw ? doc.getMap('values') : doc.map('values');
	try {
		globalThis.gc();
		const before = process.memoryUsage().heapUsed;
		for (let start = 0; start < writes; start += batch) {
			doc.transact(() => {
				for (let i = start; i < start + batch; i++) map.set('progress', i);
			});
		}
		const heap = process.memoryUsage().heapUsed - before;
		const peakKiB = process.resourceUsage().maxRSS;
		globalThis.gc();
		const retained = process.memoryUsage().heapUsed - before;
		assert.equal(map.size, 1);
		assert.equal(map.get('progress'), writes - 1);
		assert.equal(requests, 0);
		assert.deepEqual(authority.stateVector('record'), initial);
		console.log(JSON.stringify({ heap, retained, peakKiB }));
	} finally {
		doc.destroy();
		authority.destroy();
	}
}
