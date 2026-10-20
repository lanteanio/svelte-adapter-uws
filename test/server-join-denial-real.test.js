import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';

const describeUWS = hasUWS ? describe : describe.skip;

describeUWS('server joins during a denied wire subscription', () => {
	let server;
	const clients = [];

	beforeAll(async () => {
		server = await startRealRuntime({ variant: 'parkserverjoin' });
	}, 400_000);

	afterAll(async () => {
		for (const client of clients) client.close();
		await server?.stop();
	});

	for (const wire of ['subscribe', 'subscribe-batch']) {
		for (const method of ['platform', 'tracked']) {
			it(`${wire} denial ${method === 'platform' ? 'preserves the server grant' : 'unwinds ungranted tracked membership'}`, async () => {
				const client = await connectRealClient(server.wsUrl);
				clients.push(client);
				const topic = `room-${wire}-${method}`;
				const ref = 1;
				client.send(wire === 'subscribe' ? { type: wire, topic, ref } : { type: wire, topics: [topic], ref });
				expect(await client.waitFor((f) => f?.event === 'parked' && f.data?.topic === topic, 2000)).not.toBeNull();

				client.send({ type: 'join', method, topic });
				const joined = await client.waitFor((f) => f?.event === 'joined', 2000);
				expect(joined?.parsed.data).toEqual({ allowed: true, count: 1 });

				client.send({ type: 'release' });
				const answer = await client.waitFor((f) => f?.topic === topic && f.ref === ref, 2000);
				expect(answer?.parsed).toMatchObject({ type: 'subscribe-denied', reason: 'FORBIDDEN' });

				// The final marker follows the publication on this same connection.
				// Its arrival makes both delivery and non-delivery observable.
				const nonce = `${wire}-${method}`;
				client.send({ type: 'inspect', topic, nonce });
				const inspected = await client.waitFor((f) => f?.event === 'inspected' && f.data?.nonce === nonce, 2000);
				const granted = method === 'platform';
				expect(inspected?.parsed.data).toEqual({ nonce, count: granted ? 1 : 0, unsubscribes: granted ? 0 : 1 });
				const delivered = client.frames.map((raw) => JSON.parse(raw)).filter((f) => f.event === 'after-denial' && f.data?.nonce === nonce);
				expect(delivered).toHaveLength(granted ? 1 : 0);
				client.close();
			});
		}
	}
});
