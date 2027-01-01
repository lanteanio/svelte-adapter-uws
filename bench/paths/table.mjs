// Makes the table out of what run.mjs wrote: node table.mjs results.jsonl ...

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const median = (/** @type {number[]} */ values) => {
	const sorted = values.toSorted((a, b) => a - b), middle = sorted.length >> 1;
	return sorted.length === 0 ? NaN : sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/**
 * The median of every number for every path and arm, and the lower quarter of the
 * instructions: a compiler that wakes up in one of the measurements moves the
 * median, but not that one.
 * @param {string} text
 */
export function collect(text) {
	/** @type {Map<string, { path: string, group: string, windows: Map<string, any[]>, profiles: Map<string, any> }>} */
	const all = new Map();
	const row = (/** @type {any} */ entry) => {
		let found = all.get(entry.path);
		if (found === undefined) all.set(entry.path, found = { path: entry.path, group: entry.group, windows: new Map(), profiles: new Map() });
		found.group ??= entry.group;
		return found;
	};
	for (const line of text.split('\n')) {
		if (line === '') continue;
		const entry = JSON.parse(line);
		if (entry.type === 'profile') row(entry).profiles.set(entry.arm, entry);
		if (entry.type !== 'window' || entry.failed !== undefined) continue;
		const { windows } = row(entry), list = windows.get(entry.arm);
		if (list === undefined) windows.set(entry.arm, [entry]);
		else list.push(entry);
	}
	return [...all.values()].map(({ path, group, windows, profiles }) => ({
		path, group, profiles, arms: new Map([...windows].map(([arm, list]) => {
			const middle = (/** @type {(one: any) => number} */ of) => median(list.map(of));
			const work = (/** @type {any} */ one) => one.user + one.kernel;
			const sorted = list.map(work).toSorted((a, b) => a - b), at = (/** @type {number} */ part) => sorted[Math.round((sorted.length - 1) * part)];
			/** @type {Record<string, number>} */
			const by = {};
			for (const call of new Set(list.flatMap((one) => Object.keys(one.by)))) by[call] = middle((one) => one.by[call] ?? 0);
			return [arm, {
				windows: list.length, work: middle(work), user: middle((one) => one.user), kernel: middle((one) => one.kernel), cpu: middle((one) => one.cpu), objects: median(list.flatMap((one) => one.objects ?? [])),
				calls: middle((one) => one.calls), bytes: middle((one) => one.bytes), rate: middle((one) => one.rate), p50: middle((one) => one.p50), p99: middle((one) => one.p99), busy: middle((one) => one.busy),
				memory: middle((one) => one.memory), low: at(0.25), spread: (at(0.75) - at(0.25)) / median(sorted), by
			}];
		}))
	}));
}

const short = (/** @type {number | undefined} */ value) => value === undefined || Number.isNaN(value) ? '-' : value >= 1e6 ? (value / 1e6).toFixed(2) + 'M' : value >= 1e4 ? (value / 1e3).toFixed(0) + 'k' : value >= 1e3 ? (value / 1e3).toFixed(1) + 'k' : value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2);
const percent = (/** @type {number} */ ratio) => (ratio >= 1 ? '+' : '') + ((ratio - 1) * 100).toFixed(Math.abs(ratio - 1) < 0.1 ? 1 : 0) + ' %';
const times = (/** @type {number} */ ratio) => Number.isFinite(ratio) ? ratio.toFixed(ratio < 10 ? 2 : 0) + 'x' : '-';

/** What belongs to the engine in the last column: objects, strings, JSON, compiling. @type {Record<string, string>} */
const GROUPS = { engine: 'V8', compiler: 'V8', JSON: 'V8', 'copying and memory': 'V8', 'Node in JavaScript': 'V8', 'framework and app': 'app', 'garbage collection': 'GC', adapter: 'our JS' };

/**
 * The numbers of one row of the table.
 * @param {ReturnType<typeof collect>[number]} row
 * @param {{ paths: any[], rows: ReturnType<typeof collect>, arm: string, before: string, again: string, others: string[], json: (bytes: number) => number }} context
 */
export function judge(row, { paths, rows, arm, before, again, others, json }) {
	const mine = row.arms.get(arm), old = row.arms.get(before), control = row.arms.get(again), one = paths.find((path) => path.name === row.path);
	const best = others.map((name) => ({ name, cpu: row.arms.get(name)?.cpu ?? Infinity })).toSorted((a, b) => a.cpu - b.cpu)[0];
	/** Of the median and the lower quarter the one that says less. @param {any} a @param {any} b */
	const ratio = (a, b) => {
		const middle = a.work / b.work, low = a.low / b.low;
		return (middle - 1) * (low - 1) <= 0 ? 1 : Math.abs(middle - 1) < Math.abs(low - 1) ? middle : low;
	};
	const change = mine && old ? ratio(mine, old) : NaN, noise = mine && control ? Math.abs(control.work / mine.work - 1) : NaN;
	// Twice what two identical servers differ by, and never less than two percent.
	const doubt = Math.max(Number.isNaN(noise) ? 0 : noise * 2, 0.02);
	/** The least a path costs: a measured one, or the sum of others that do the same work. */
	const least = (/** @type {string} */ name) => {
		const other = rows.find((candidate) => candidate.path === name), entry = paths.find((path) => path.name === name);
		const arm = other?.arms.get('floor');
		return arm === undefined ? undefined : { cpu: arm.cpu + json(entry?.json ?? 0) / 3000, work: arm.work + json(entry?.json ?? 0), calls: arm.calls };
	};
	let floor = least(row.path);
	if (floor === undefined && one?.least !== undefined) {
		const parts = one.least.map(least);
		if (parts.every((/** @type {any} */ part) => part !== undefined)) floor = {
			cpu: parts.reduce((/** @type {number} */ sum, /** @type {any} */ part) => sum + part.cpu, 0), work: parts.reduce((/** @type {number} */ sum, /** @type {any} */ part) => sum + part.work, 0), calls: parts.reduce((/** @type {number} */ sum, /** @type {any} */ part) => sum + part.calls, 0)
		};
	}
	return {
		row, one, mine, old, control, change, noise, doubt, best, bare: row.arms.get('bare'), floor,
		lost: change - 1 > doubt ? change - 1 : 0, won: 1 - change > doubt ? 1 - change : 0,
		behind: mine && best && Number.isFinite(best.cpu) ? mine.cpu / best.cpu : NaN, distance: mine && floor ? mine.work / floor.work : NaN
	};
}

/** @param {Parameters<typeof judge>[1]} context */
export function table(context) {
	const { rows, arm, before, others } = context;
	const judged = rows.filter((row) => row.arms.has(arm)).map((row) => judge(row, context));
	const weight = (/** @type {ReturnType<typeof judge>} */ one) => Math.max(one.lost, Number.isNaN(one.behind) ? 0 : one.behind - 1);
	const lines = [
		`| path | ${before} | ${arm} | change | control | ${others.join(' | ')} | against the best | without adapter | floor | distance | system calls: now, least | who uses it, percent |`,
		'|' + ' --- |'.repeat(11 + others.length)
	];
	for (const one of judged.toSorted((a, b) => weight(b) - weight(a))) {
		const profile = one.row.profiles.get(arm);
		/** @type {Record<string, number>} */
		const shares = {};
		for (const [name, share] of Object.entries(profile?.owners ?? {})) { const group = GROUPS[name] ?? name; shares[group] = (shares[group] ?? 0) + Number(share); }
		const who = Object.entries(shares).filter(([, share]) => share >= 3).sort((a, b) => b[1] - a[1]).map(([name, share]) => `${name} ${Math.round(share)}`).join(', ');
		const cell = (/** @type {any} */ value) => value === undefined ? '-' : `${short(value.work)} / ${short(value.cpu)}`;
		lines.push(`| ${[
			one.row.path, cell(one.old), cell(one.mine), Number.isNaN(one.change) ? 'new' : one.lost > 0 ? `**${percent(one.change)}**` : one.won > 0 ? percent(one.change) : `${percent(one.change)} (same)`,
			Number.isNaN(one.noise) ? '-' : (one.noise * 100).toFixed(1) + ' %', ...others.map((name) => cell(one.row.arms.get(name))), Number.isNaN(one.behind) ? '-' : one.behind > 1.05 ? `**${times(one.behind)} ${one.best.name}**` : times(one.behind),
			cell(one.bare), cell(one.floor), times(one.distance), `${short(one.mine?.calls)}, ${short(one.floor?.calls)}`, who
		].join(' | ')} |`);
	}
	return lines.join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const { paths } = await import('./paths.mjs');
	const here = path.dirname(fileURLToPath(import.meta.url));
	const rows = collect(process.argv.slice(2).map((file) => readFileSync(file, 'utf8')).join('\n'));
	// Instructions to read and write a message as JSON once, from constants.mjs.
	/** @type {{ json: Array<[number, number]> }} */
	const constants = (() => { try { return JSON.parse(readFileSync(path.join(here, 'work', 'constants.json'), 'utf8')); } catch { return { json: [] }; } })();
	const json = (/** @type {number} */ bytes) => {
		if (bytes === 0 || constants.json.length < 2) return 0;
		const [[small, a], [large, b]] = [constants.json[0], constants.json[constants.json.length - 1]];
		return a + ((b - a) * (bytes - small)) / (large - small);
	};
	console.log(table({ paths, rows, arm: 'uws', before: 'uws-old', again: 'again', others: ['ws', 'bunserve'], json }));
}
