import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { boot } from './server.mjs';

const app = await boot();
const frames = [];
const client = new WebSocket(app.wsUrl);
client.addEventListener('message', ({ data }) => { frames.push(JSON.parse(data)); });

async function waitForFrame(predicate, description) {
	for (let remaining = 200; remaining > 0; remaining--) {
		const frame = frames.find(predicate);
		if (frame) return frame;
		await wait(10);
	}
	assert.fail(description);
}

try {
	await Promise.race([
		once(client, 'open'),
		once(client, 'error').then(() => { throw new Error('The packed consumer did not open a WebSocket.'); })
	]);
	client.send(JSON.stringify({ type: 'subscribe', topic: 'presence-audit', ref: 1 }));
	await waitForFrame((frame) => frame.type === 'subscribed' && frame.topic === 'presence-audit' && frame.ref === 1,
		'The packed consumer never acknowledged the subscription.');

	assert.equal(app.announce(app.platform, {
		id: 'operator-1', name: 'Alice', sessionToken: 'fixture-only-session'
	}), true);
	const delivered = await waitForFrame((frame) => frame.topic === 'presence-audit' && frame.event === 'changed',
		'The migrated publish never reached a real subscriber.');
	assert.deepEqual(delivered.data, { id: 'operator-1', name: 'Alice' });
	assert.equal('seq' in delivered, false);

	// The same publish without the migration edit must still stamp its seq.
	assert.equal(app.platform.publish('presence-audit', 'changed', { id: 'control' }), true);
	const control = await waitForFrame((frame) => frame.topic === 'presence-audit' && frame.data?.id === 'control',
		'The control publish never reached a real subscriber.');
	assert.equal(typeof control.seq, 'number');
	assert.equal(JSON.stringify(frames).includes('fixture-only-session'), false);
} finally {
	client.close();
	await app.close();
}
