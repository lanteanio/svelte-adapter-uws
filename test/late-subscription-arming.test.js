import { expect, it } from 'vitest';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { hasUWS, connectRealClient, freePort, EVAL_TIME_ENV } from './helpers/real-runtime.js';

it.runIf(hasUWS)('rechecks early wire subscriptions when real init arms the gate', async () => {
	expect(buildFixtureOnce('latearm')).toBe(true);
	const previous = EVAL_TIME_ENV.map(key => [key, process.env[key]]);
	const key = Symbol.for('fixture.subscribe.init');
	const gate = globalThis[key] = { started: Promise.withResolvers(), finish: Promise.withResolvers() };
	let client, handler, boot;
	try {
		for (const [name] of previous) delete process.env[name];
		handler = await import(new URL('./fixture/build-late-arm/handler.js', import.meta.url).href);
		const port = await freePort();
		boot = handler.start('127.0.0.1', port);
		const platform = await Promise.race([gate.started.promise, boot.then(() => { throw new Error('init returned early'); })]);
		client = await connectRealClient('ws://127.0.0.1:' + port + '/ws');
		expect(await client.waitFor(f => f.event === 'ready', 2000)).toBeTruthy();
		client.send({ type: 'subscribe-batch', topics: ['staff', 'news'], ref: 42 });
		expect(await client.waitFor(f => f.type === 'subscribed' && f.topic === 'news', 2000)).toBeTruthy();
		gate.finish.resolve();
		await boot;
		expect(platform.subscribers('news')).toBe(0);
		expect(platform.subscribers('staff')).toBe(1);
		platform.publish('news', 'put', 1);
		platform.publish('staff', 'put', 2);
		expect((await client.waitFor(f => f.type === 'subscribe-denied', 2000))?.parsed).toMatchObject({
			topic: 'news', reason: 'FORBIDDEN', ref: 42
		});
		expect((await client.waitFor(f => f.event === 'put', 2000))?.parsed).toMatchObject({ topic: 'staff', data: 2 });
		expect(client.frames.some(line => JSON.parse(line).topic === 'news' && JSON.parse(line).event === 'put')).toBe(false);
	} finally {
		gate.finish.resolve();
		client?.close();
		await boot?.catch(() => {});
		await handler?.shutdown();
		handler?.forceCloseApp();
		delete globalThis[key];
		for (const [name, value] of previous) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
}, 400000);
