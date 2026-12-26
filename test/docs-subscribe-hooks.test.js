import { globSync, readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// A `subscribe` hook decides about every topic a client asks for, and one that
// returns nothing admits. Every hook the docs print has to refuse a topic it
// does not know, and to let somebody into one it names.

const root = new URL('../', import.meta.url);
const files = globSync(['README.md', 'docs/**/*.md', 'src/**/*.d.ts'], { cwd: root })
	.map((file) => file.replaceAll('\\', '/'))
	.filter((file) => !/prereleases\.md$/.test(file));

// What an example gets from outside. While a hook decides, a helper called by its
// name gives `answer`. A method, such as `presence.hooks.subscribe` or
// `platform.send`, answers nothing, like a plugin hook that has no objection.
let answer;
let asked;
const given = new WeakSet();
function outside(depth = 0) {
	const value = new Proxy(function () {}, {
		get: (_target, key) => {
			if (key === 'then') return undefined;
			// A list of the allowed topics holds the one that is asked for.
			return key === Symbol.iterator ? () => [asked].values() : outside(depth + 1);
		},
		apply: () => (answer === undefined || answer === true ? outside() : depth ? undefined : answer)
	});
	given.add(value);
	return value;
}

const language = new Set(runInNewContext('Object.getOwnPropertyNames(globalThis)'));

function load(code) {
	const { outputText } = ts.transpileModule(code, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
	if (!/\bexports\.subscribe(?:Batch)?\b/.test(outputText)) return null;
	const exports = {};
	const own = { exports, require: () => outside(-1) };
	const names = new Proxy(own, {
		has: (_target, key) => key in own || !language.has(key),
		// `with` asks for Symbol.unscopables first.
		get: (_target, key) => (typeof key === 'symbol' ? undefined : (own[key] ?? outside()))
	});
	runInNewContext(`(function (scope) { with (scope) {\n${outputText}\n} })`)(names);
	return exports;
}

const printed = files.flatMap((file) => {
	const text = readFileSync(new URL(file, root), 'utf8').replaceAll('\r', '').replace(/^[ \t]*\* ?/gm, '');
	return [...text.matchAll(/^```(?:js|ts)\b.*\n([\s\S]*?)^```/gm)].flatMap(([, code]) => {
		const hooks = load(code);
		// A plugin hook exported as it is decides nothing, the server grants the topics.
		return hooks && !given.has(hooks.subscribe ?? hooks.subscribeBatch) ? [{ file, code, hooks }] : [];
	});
});

async function decide(hooks, topic, user, says) {
	answer = says;
	asked = topic;
	const ws = { getUserData: () => user };
	try {
		if (!hooks.subscribeBatch) return await hooks.subscribe(ws, topic, { platform: outside() });
		const verdicts = await hooks.subscribeBatch(ws, [topic], { platform: outside() });
		return typeof verdicts === 'string' ? verdicts : verdicts?.[topic];
	} catch (error) {
		if (error.name === 'ReferenceError') throw error;
		return 'INTERNAL_ERROR';
	} finally {
		answer = undefined;
	}
}

const refused = (value) => value === false || (typeof value === 'string' && value !== '');

describe('subscribe hooks printed in the docs', () => {
	it('are found', () => {
		expect(printed.length).toBeGreaterThan(12);
	});

	it.each(printed)('the hook in $file refuses a topic it does not know', async ({ code, hooks }) => {
		// The migration guide also prints the old rule for `__cursor:` names, which did not protect the topic.
		if (code.includes("startsWith('__cursor:') && !isMember")) return;
		const member = { id: 'bob', userId: 'bob', role: 'member', authenticated: true };
		for (const user of [{}, member]) {
			expect(await decide(hooks, 'invoices:alice', user, false)).toSatisfy(refused);
		}
	});

	it.each(printed)('the hook in $file lets somebody into a topic', async ({ code, hooks }) => {
		const user = { id: 'bob', userId: 'bob', role: 'admin', isAdmin: true, isVip: true, room: 'room:1' };
		const names = [...code.matchAll(/['"`]([\w:]+)(?:['"`]|\$\{)/g)].map(([, name]) => name);
		const admitted = [];
		for (const topic of ['room:1', ...names, ...names.map((name) => name + '1'), ...names.map((name) => name + 'bob')]) {
			if (!refused(await decide(hooks, topic, user, true))) admitted.push(topic);
		}
		expect(admitted).not.toEqual([]);
	});
});
