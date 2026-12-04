// Compare the fixed-window consume path with a byte-identical baseline control.
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withArchivedSource } from './_archive-source.mjs';

const script = fileURLToPath(import.meta.url);
const shapes = {
	ip: { keyBy: 'ip' },
	function: { keyBy: (ws) => ws.getUserData().principal },
	tenant: { keyBy: (ws) => ws.getUserData().principal, tenant: (ws) => ws.getUserData().tenant }
};

async function sample(directory, shape, operations, warmup, smoke) {
	const file = resolve(directory, 'src/plugins/ratelimit/server.js');
	const { createRateLimit } = await import(pathToFileURL(file));
	const points = warmup + operations + 1;
	const limiter = createRateLimit({ ...shapes[shape], interval: 600_000, points });
	const userData = { remoteAddress: '192.0.2.1', principal: 'member', tenant: 'workspace' };
	const ws = { getUserData: () => userData };

	function consume(count, startingAllowance) {
		let sum = 0;
		for (let i = 0; i < count; i++) {
			const result = limiter.consume(ws);
			if (!result.allowed) throw new Error('Resident allowance ran out');
			sum += result.remaining;
		}
		const expected = count * (startingAllowance - (count + 1) / 2);
		if (sum !== expected) throw new Error('Unexpected allowance or refill in ' + shape);
	}

	consume(warmup, points);
	const start = performance.now();
	consume(operations, points - warmup);
	return { shape, operations, remaining: 1, ...(smoke ? {} : { ns: (performance.now() - start) * 1e6 / operations }) };
}

function median(values) {
	const sorted = values.slice().sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

async function compare(ref, smoke) {
	const rounds = smoke ? 1 : 11;
	const operations = smoke ? 1_000 : 5_000_000;
	const warmup = smoke ? 100 : 200_000;
	const candidate = resolve('.');
	await withArchivedSource(ref, async (archived) => {
		const arms = ['base', 'control', 'candidate'];
		console.log(JSON.stringify({ node: process.version, base: ref, candidate: 'working tree', rounds, operations, warmup, smoke }));
		for (const shape of Object.keys(shapes)) {
			const readings = { base: [], control: [], candidate: [] };
			for (let round = 0; round < rounds; round++) {
				const start = round % arms.length;
				const order = [...arms.slice(start), ...arms.slice(0, start)];
				if (Math.floor(round / arms.length) % 2) order.reverse();
				for (const arm of order) {
					const directory = arm === 'candidate' ? candidate : archived;
					const args = [script, '--sample', directory, shape, String(operations), String(warmup)];
					if (smoke) args.push('--smoke');
					const result = JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000 }));
					readings[arm].push(result);
				}
			}
			if (smoke) {
				console.log(JSON.stringify({ shape, validated: readings }));
				continue;
			}
			const samples = Object.fromEntries(arms.map(arm => [arm, readings[arm].map(result => result.ns)]));
			const medians = Object.fromEntries(arms.map(arm => [arm, median(samples[arm])]));
			const delta = (a, b) => 100 * (medians[a] / medians[b] - 1);
			console.log(JSON.stringify({
				shape, medians, samples,
				controlVsBasePct: delta('control', 'base'),
				candidateVsBasePct: delta('candidate', 'base'),
				candidateVsControlPct: delta('candidate', 'control')
			}));
		}
	});
}

const [ref, ...args] = process.argv.slice(2);
if (ref === '--sample') {
	const [directory, shape, operations, warmup, smoke] = args;
	console.log(JSON.stringify(await sample(directory, shape, Number(operations), Number(warmup), smoke === '--smoke')));
} else {
	if (!ref || !/^[0-9a-f]{7,40}$/.test(ref) || args.length > 1 || (args.length === 1 && args[0] !== '--smoke')) {
		throw new Error('Usage: node bench/micro-ratelimit-consume-ab.mjs <base-commit> [--smoke]');
	}
	await compare(ref, args.includes('--smoke'));
}
