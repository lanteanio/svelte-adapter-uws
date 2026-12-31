import { test, expect } from '@playwright/test';
import { WebSocket } from 'ws';

async function connect(url) {
	const ws = new WebSocket(url);
	const frames = [];
	ws.on('message', (raw, binary) => {
		if (!binary) frames.push(JSON.parse(raw.toString()));
	});
	await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
	return { ws, frames, send: frame => ws.send(JSON.stringify(frame)) };
}

test('a page sees the same serialized game data as a plain socket', async ({ page, baseURL }, testInfo) => {
	const topic = 'game-json-form';
	const wsUrl = baseURL.replace(/^http/, 'ws') + '/ws';
	await page.goto(baseURL);
	await page.evaluate(async ({ wsUrl, topic }) => {
		const ws = new WebSocket(wsUrl);
		ws.binaryType = 'arraybuffer';
		window.__gameJsonSocket = ws;
		window.__gameJsonFrames = [];
		ws.onmessage = event => {
			window.__gameJsonFrames.push(typeof event.data === 'string' ? JSON.parse(event.data) : { type: 'binary' });
		};
		await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
		ws.send(JSON.stringify({ type: 'hello', caps: ['game.fanout:1'] }));
		ws.send(JSON.stringify({ type: 'subscribe', topic, ref: 1 }));
	}, { wsUrl, topic });
	const plain = await connect(wsUrl);
	const sender = await connect(wsUrl);
	try {
		plain.send({ type: 'subscribe', topic, ref: 1 });
		await expect.poll(() => plain.frames.some(frame => frame.type === 'subscribed' && frame.topic === topic)).toBe(true);
		await expect.poll(() => page.evaluate(() => window.__gameJsonFrames.some(frame => frame.type === 'subscribed'))).toBe(true);
		sender.send({ type: 'game-json-parity-check', topic });
		await expect.poll(() => plain.frames.filter(frame => frame.topic === topic && frame.event).length).toBe(4);
		const expected = plain.frames.filter(frame => frame.topic === topic && frame.event).slice(0, 2);
		expect(expected.map(frame => frame.data)).toEqual([
			{ user: { id: 1 }, nested: [{ id: 2 }], at: '2026-01-02T03:04:05.000Z', url: 'https://example.test/a' },
			[{ id: 4 }]
		]);
		await expect.poll(() => page.evaluate(topic => window.__gameJsonFrames.filter(frame => frame.topic === topic && frame.event).length, topic)).toBe(testInfo.project.name === 'dev' ? 4 : 2);
		const pageFrames = await page.evaluate(topic => window.__gameJsonFrames.filter(frame => frame.topic === topic && frame.event), topic);
		expect(pageFrames).toEqual(testInfo.project.name === 'dev' ? plain.frames.filter(frame => frame.topic === topic && frame.event) : expected);
		expect(JSON.stringify(pageFrames)).not.toContain('passwordHash');
	} finally {
		plain.ws.terminate();
		sender.ws.terminate();
		await page.evaluate(() => window.__gameJsonSocket?.close());
	}
});
