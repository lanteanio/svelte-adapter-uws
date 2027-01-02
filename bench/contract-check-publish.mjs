// Does a check of the platform contract make later publishes dearer?
//
// Every bus of the extensions calls assertPlatformContract() when it starts.
// The check must leave the platform as it was: reading `platform.metrics`, for
// example, turns the metrics on, and each publish then counts itself.
//
// "unchecked" publishes on the built server as it starts, "checked" after the
// check, and "again" is a second "unchecked": what differs there is noise.
//
// Usage: node bench/contract-check-publish.mjs [rounds] [publishes]
// Ends with an error when "checked" costs 5 percent more than "unchecked" and
// more than the noise explains.

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [rounds = 9, publishes = 300_000, arm] = process.argv.slice(2);
const self = fileURLToPath(import.meta.url);

if (arm) {
	const { startRealRuntime } = await import('../test/helpers/real-runtime.js');
	const { variantOut } = await import('../test/fixture/variants.js');
	const { assertPlatformContract, PLATFORM_CONTRACT } = await import('../src/platform-contract.js');
	const runtime = await startRealRuntime({ variant: 'default' });
	const handler = path.resolve(path.dirname(self), '../test/fixture', variantOut('default'), 'handler/platform.js');
	const { platform } = await import(pathToFileURL(handler).href);
	if (arm === 'checked') assertPlatformContract(platform, PLATFORM_CONTRACT, { context: 'worker' });
	const publish = async (count) => {
		for (let i = 0; i < count; i++) {
			platform.publish('bench', 'event', i);
			// Real publishes come in turns, and some of the work waits for the end of one.
			if (i % 100 === 99) await new Promise(setImmediate);
		}
	};
	await publish(Number(publishes) / 3);
	const before = process.cpuUsage();
	await publish(Number(publishes));
	const { user, system } = process.cpuUsage(before);
	console.log('RESULT ' + (user + system) * 1000 / Number(publishes));
	await runtime.stop();
	process.exit(0);
}

const arms = ['unchecked', 'checked', 'again'];
const results = Object.fromEntries(arms.map((name) => [name, []]));
for (let round = 0; round < Number(rounds); round++) {
	for (const name of round % 2 ? arms.toReversed() : arms) {
		const child = spawnSync(process.execPath, [self, rounds, publishes, name], { encoding: 'utf8' });
		const line = child.stdout.split('\n').find((text) => text.startsWith('RESULT '));
		if (!line) throw new Error(name + ' failed\n' + child.stdout + child.stderr);
		results[name].push(Number(line.slice(7)));
	}
}
const median = (values) => values.toSorted((a, b) => a - b)[values.length >> 1];
const base = median(results.unchecked);
const change = (name) => 100 * (median(results[name]) / base - 1);
for (const name of arms) {
	const values = results[name];
	console.log(`${name.padEnd(10)} ${median(values).toFixed(0).padStart(6)} ns CPU for one publish (${Math.min(...values).toFixed(0)} to ${Math.max(...values).toFixed(0)}), ${change(name) >= 0 ? '+' : ''}${change(name).toFixed(1)} %`);
}
if (change('checked') > 5 + Math.abs(change('again'))) {
	console.error('The check made publishes dearer.');
	process.exit(1);
}
