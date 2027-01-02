import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { analyze } from '../scripts/check-young-functions.js';

const cwd = new URL('..', import.meta.url);

describe('functions that V8 would keep until a full collection', () => {
	it('are reported where a function is made for a property, and nowhere else', () => {
		const source = `
			module.exports.once = () => {};
			function serve(res) {
				res.end = () => {};
				(/** @type {any} */ (res)).close = async function close() {};
				this.handlers[res.id] = (x) => x;
				const write = () => {};
				res.write = write;
				res.list = [() => {}, { run: () => {} }];
				let later;
				later = () => {};
			}
			class Room { leave = () => {}; join() {} }
		`;
		expect(analyze(source, 'a.js').problems.map((problem) => problem.split(' gets ')[0])).toEqual(['a.js:4: res.end', 'a.js:5: res.close', 'a.js:6: this.handlers[res.id]']);
		const some = analyze(source, 'a.js', { 'res.end': 'once', gone: 'once' });
		expect(some.problems).toHaveLength(2);
		expect([...some.used]).toEqual(['res.end']);
	});

	it('are not in the server', () => {
		expect(execFileSync(process.execPath, ['scripts/check-young-functions.js'], { cwd, encoding: 'utf8' })).toContain('files OK');
	});

	// Each answer refers to 8 kB. The last compiler of V8 would hide the difference.
	it('leave nothing behind when every answer is measured or traced', () => {
		const probe = `
			import v8 from 'node:v8';
			import { createTransportMetricHooks } from './src/runtime/transport-metrics.js';
			const metric = { inc() {}, observe() {} };
			const hooks = createTransportMetricHooks({ httpRequests: metric, httpDuration: metric, upgradeDuration: metric }, () => 1);
			const respond = (res) => {
				res.onAborted(() => {});
				res.writeStatus('200 OK').end('ok');
			};
			const serve = hooks.instrumentHttp(respond, 'get'), { upgrade } = hooks.instrumentWebSocket({ upgrade: respond });
			const response = () => ({
				body: new Array(1000).fill(1),
				writeStatus() { return this; }, end() { return this; }, tryEnd() { return [true, true]; }, endWithoutBody() { return this; }, close() { return this; }, upgrade() {}, onAborted() { return this; }
			});
			const old = () => v8.getHeapSpaceStatistics().find((space) => space.space_name === 'old_space').space_used_size;
			const grown = [];
			for (const answer of [(res) => serve(res, { getMethod: () => 'get' }), (res) => upgrade(res, {}, {})]) {
				for (let i = 0; i < 100; i++) answer(response());
				gc(); gc();
				const before = old();
				for (let i = 0; i < 2000; i++) {
					answer(response());
					if (i % 100 === 0) gc({ type: 'minor' });
				}
				gc({ type: 'minor' });
				grown.push(old() - before);
			}
			console.log(Math.max(...grown));
		`;
		const grown = Number(execFileSync(process.execPath, ['--expose-gc', '--no-opt', '--input-type=module', '-e', probe], { cwd, encoding: 'utf8' }));
		expect(grown).toBeLessThan(3_000_000);
	});
});
