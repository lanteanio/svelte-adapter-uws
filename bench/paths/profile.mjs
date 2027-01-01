// Who uses the time of a server: the kernel, the library, the adapter, the
// framework, the app, the engine or the garbage collector.

import { execFileSync, spawn } from 'node:child_process';
import { family } from './counters.mjs';

// The parser of the engine reads programs, this one reads messages.
const JSON_WORK = /Json(Parser|Stringif|Data)|JSDataObjectBuilder/;
const GARBAGE = /Scaveng|MarkCompact|Marking|Sweep|Evacuat|ConcurrentMark|GlobalHandles|YoungGeneration|MinorMark|Heap::|heap::|PagedSpace|NewSpace|FreeList|Compactor|RootVisit|Worklist|BodyDescriptor/;

/** @param {string} symbol @param {string} library @param {string} thread */
function owner(symbol, library, thread) {
	if (library.includes('kernel') || library.startsWith('[k') || library === '[vdso]') return 'kernel';
	if (library.endsWith('.node')) return 'library';
	if (/^(JS:|LazyCompile:|Function:|Script:|RegExp:)/.test(symbol)) {
		if (/\/build-[a-z]+\/server\//.test(symbol)) return 'framework and app';
		if (/\/build-[a-z]+\//.test(symbol)) return 'adapter';
		if (symbol.startsWith('RegExp:')) return 'engine';
		if (/\/bare\.mjs/.test(symbol)) return 'adapter';
		return 'Node in JavaScript';
	}
	if (JSON_WORK.test(symbol)) return 'JSON';
	if (GARBAGE.test(symbol) || /V8Worker|DelayedTaskSched/.test(thread) && !/Compil|compiler/.test(symbol)) return 'garbage collection';
	if (/compiler|Compil|Turbo|Maglev|Parser|Bytecode/.test(symbol) || /V8Worker/.test(thread)) return 'compiler';
	if (/libc|ld-linux/.test(library)) return 'copying and memory';
	return 'engine';
}

/**
 * Samples a process until the returned function is called, which answers with
 * the share of each owner and the hottest places.
 * @param {number} pid @param {string} file
 */
export async function sample(pid, file) {
	const child = spawn('perf', ['record', '-q', '-e', 'instructions', '-F', '4000', '-p', family(pid).join(','), '-o', file], { stdio: 'ignore' });
	const exited = new Promise((resolve) => child.once('exit', resolve));
	await new Promise((resolve) => setTimeout(resolve, 300));
	return async () => {
		child.kill('SIGINT');
		await exited;
		const text = execFileSync('perf', ['script', '-i', file, '-F', 'comm,period,ip,sym,dso'], { encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'ignore'] });
		/** @type {Record<string, number>} */
		const owners = {}, places = {};
		let all = 0;
		for (const line of text.split('\n')) {
			const match = /^\s*(.+?)\s+(\d+)\s+([0-9a-f]+) (.*) \((.*)\)$/.exec(line);
			if (match === null) continue;
			const [, thread, period, , symbol, library] = match, weight = Number(period), who = owner(symbol, library, thread);
			all += weight;
			owners[who] = (owners[who] ?? 0) + weight;
			const place = who + ': ' + symbol.replace(/file:\/\/\S*\/build-[a-z]+\//, '').slice(0, 110);
			places[place] = (places[place] ?? 0) + weight;
		}
		const part = (/** @type {Record<string, number>} */ values, /** @type {number} */ most) => Object.fromEntries(Object.entries(values).sort((a, b) => b[1] - a[1]).slice(0, most).map(([name, value]) => [name, +((value / all) * 100).toFixed(1)]));
		return { owners: part(owners, 10), places: part(places, 40) };
	};
}
