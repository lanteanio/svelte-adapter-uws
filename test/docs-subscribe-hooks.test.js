import { globSync, readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

// A `subscribe` hook decides about every topic a client asks for, and one that
// returns nothing admits. Every hook the docs print has to refuse a topic it
// does not know. Lookups find nothing here, and a plugin hook has no objection.

const root = new URL('../', import.meta.url);
const files = globSync(['README.md', 'docs/**/*.md', 'src/**/*.d.ts'], { cwd: root })
	.map((file) => file.replaceAll('\\', '/'))
	.filter((file) => !/prereleases\.md$/.test(file));

const printed = files.flatMap((file) => {
	const text = readFileSync(new URL(file, root), 'utf8').replaceAll('\r', '').replace(/^[ \t]*\* ?/gm, '');
	return [...text.matchAll(/^```js\b.*\n([\s\S]*?)^```/gm)].flatMap(([, code]) =>
		[...code.matchAll(/^export ((?:async )?function (subscribe|subscribeBatch)\([\s\S]*?^\})/gm)].map(
			([, source, name]) => ({ file, name, source })
		)
	);
});

function service() {
	return new Proxy(function () {}, { get: (_target, key) => (key === 'then' ? undefined : service()), apply: () => undefined });
}

async function answer({ name, source }, topic, user) {
	const names = new Proxy({}, {
		has: (_target, key) => key !== name && !(key in globalThis),
		// `with` asks for Symbol.unscopables first.
		get: (_target, key) => (typeof key === 'symbol' ? undefined : service())
	});
	const hook = runInNewContext(`(function (scope) { with (scope) { return ${source}; } })`)(names);
	const ws = { getUserData: () => user };
	try {
		if (name === 'subscribe') return await hook(ws, topic, { platform: service() });
		return (await hook(ws, [topic], { platform: service() }))?.[topic];
	} catch (error) {
		if (error.name === 'ReferenceError') throw error;
		return 'INTERNAL_ERROR';
	}
}

const refused = (value) => value === false || (typeof value === 'string' && value !== '');

describe('subscribe hooks printed in the docs', () => {
	it('are found', () => {
		expect(printed.length).toBeGreaterThan(12);
	});

	it.each(printed)('$name in $file refuses a topic it does not know', async (example) => {
		// The migration guide also prints the old rule for `__cursor:` names, which did not protect the topic.
		if (/startsWith\('__cursor:'\)/.test(example.source)) return;
		const member = { id: 'bob', userId: 'bob', role: 'member', authenticated: true };
		for (const user of [{}, member]) {
			expect(await answer(example, 'invoices:alice', user)).toSatisfy(refused);
		}
	});
});
