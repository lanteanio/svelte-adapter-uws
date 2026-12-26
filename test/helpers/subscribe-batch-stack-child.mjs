// One server of the surface named in the arguments, whose subscribeBatch hook asks
// about its own topic at once. Prints how often it ran and what the page was told.
import { WebSocket } from 'ws';
import * as handler from '../fixture/src/hooks.ws.parkmany.js';
import { serverSurfaces } from './server-surfaces.js';

const [, boot] = serverSurfaces.find(([name]) => name === process.argv[2]);
const server = await boot(handler, 'parkmany');
const ws = new WebSocket(server.wsUrl, { headers: { origin: server.wsUrl.replace('ws', 'http').replace('/ws', '') } });
await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
const next = (fits) => new Promise((resolve) => ws.on('message', function read(raw, binary) {
	const frame = binary ? null : JSON.parse(raw.toString());
	if (frame !== null && fits(frame)) { ws.off('message', read); resolve(frame); }
}));
const rows = {};
for (const call of ['subscribe', 'checkSubscribe']) {
	for (const depth of [0, 3, 10, 30, 100]) {
		const topic = `now:${call}:${depth}`;
		const answered = next((frame) => frame.ref === 1);
		ws.send(JSON.stringify({ type: 'subscribe', topic, ref: 1 }));
		const { type, reason } = await answered;
		const counted = next((frame) => frame.event === 'runs');
		ws.send(JSON.stringify({ type: 'runs' }));
		rows[topic] = [(await counted).data, reason ?? type];
	}
}
console.log('ROWS ' + JSON.stringify(rows));
ws.terminate();
await server.stop();
process.exit(0);
