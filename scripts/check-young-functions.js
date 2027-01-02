/**
 * Guard that no function is assigned to a property as it is made, in code of
 * the server that runs for a request, a message, a topic or a connection.
 *
 * For `res.end = () => ...` V8 allocates the function in the old generation,
 * because it takes such a property for a method that stays. The interpreter and
 * its first two compilers do so, only the last one does not. The function is
 * garbage when the request is over, but nobody notices before a full garbage
 * collection, and until then everything it refers to is kept and copied by every
 * young one: the response, the body, the user data. A name makes the
 * difference:
 *
 *   const end = () => { ... };
 *   res.end = end;
 *
 * A function in an object literal, a class field and a method are fine as they
 * are. Code that runs once for a process or a server may keep the short form
 * and stands in `once` below.
 *
 * @module scripts/check-young-functions
 */
import { isScriptEntry } from './script-entry.js';
import { readFileSync } from 'node:fs';
import { dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import * as acorn from 'acorn';

const root = resolvePath(dirname(fileURLToPath(import.meta.url)), '..');

/** What is assigned, by file, and why it runs only once. @type {Record<string, Record<string, string>>} */
export const once = {
	'src/plugins/smooth/server.js': { 'ctx.emitEvent': 'for each authority that the app creates' },
	'src/runtime/handler.js': {
		'args[last]': 'for each route of the server',
		'delegated.upgrade': 'for the WebSocket route',
		'delegated.open': 'for the WebSocket route',
		'delegated.message': 'for the WebSocket route',
		'delegated.close': 'for the WebSocket route',
		'counters.metricsSampleHook': 'when the metrics are switched on'
	},
	'src/runtime/handler/shared-wire-id.js': { 'report.reset': 'for the process' },
	'src/runtime/leak-probes.js': { 'wrapped[name]': 'for each probe of the process' },
	'src/runtime/transport-metrics.js': {
		'measured.upgrade': 'for the WebSocket route',
		'measured.message': 'for the WebSocket route',
		'measured.open': 'for the WebSocket route',
		'measured.close': 'for the WebSocket route'
	},
	'src/runtime/utils/attribution.js': { 'report.reset': 'for the process' },
	'src/runtime/utils/relay-codec-report.js': { 'reportRelayCodecFailure.dispose': 'for the process' },
	'src/runtime/utils/socket-receiver.js': {
		'target.unsubscribe': 'for the prototype of the sockets',
		'checked[name]': 'for the prototype of the sockets',
		'checked.cork': 'for the prototype of the sockets',
		'ws[name]': 'for a socket of the dev server'
	},
	'src/plugins/crdt/merge.js': { 'clients.forEach': 'for a very large delete' }
};

/**
 * @param {string} source
 * @param {string} [file]
 * @param {Record<string, string>} [allowed] what may be assigned
 * @returns {{ problems: string[], used: Set<string> }} one `file:line: ...` entry per place
 */
export function analyze(source, file = '<source>', allowed = {}) {
	const problems = /** @type {string[]} */ ([]), used = /** @type {Set<string>} */ (new Set());
	/** @param {any} node @param {boolean} inside a function */
	const walk = (node, inside) => {
		if (Array.isArray(node)) {
			for (const one of node) walk(one, inside);
			return;
		}
		if (typeof node?.type !== 'string') return;
		if (inside && node.type === 'AssignmentExpression' && node.left.type === 'MemberExpression' &&
			(node.right.type === 'FunctionExpression' || node.right.type === 'ArrowFunctionExpression')) {
			const target = source.slice(node.left.start, node.left.end).replace(/\/\*.*?\*\/|[\s()]/gs, '');
			if (Object.hasOwn(allowed, target)) used.add(target);
			else problems.push(`${file}:${node.loc.start.line}: ${target} gets a function as it is made; give the function a name first`);
		}
		const within = inside || /Function/.test(node.type);
		for (const key in node) if (key !== 'loc') walk(node[key], within);
	};
	walk(acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true }), false);
	return { problems, used };
}

function main() {
	const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'src/runtime/*.js', 'src/plugins/*.js'], { cwd: root, encoding: 'utf8' })
		.split('\n')
		.map((line) => line.trim())
		.filter((file, i, all) => file && all.indexOf(file) === i)
		// What runs in the page or in its worker.
		.filter((file) => !/\/(client|cursor-worker|interpolate|predict)[^/]*\.js$/.test(file));
	/** @type {string[]} */
	const problems = [];
	for (const file of files) {
		const allowed = once[file] ?? {};
		const found = analyze(readFileSync(resolvePath(root, file), 'utf8'), file, allowed);
		problems.push(...found.problems);
		for (const target of Object.keys(allowed)) if (!found.used.has(target)) problems.push(`${file}: ${target} is not assigned there any more; take it out of the list in scripts/check-young-functions.js`);
	}
	if (problems.length) {
		for (const problem of problems) console.error(problem);
		console.error(`\n[young-functions] ${problems.length} problem(s). scripts/check-young-functions.js explains what to write instead.`);
		process.exit(1);
	}
	console.log(`[young-functions] ${files.length} files OK`);
}

if (isScriptEntry(import.meta.url)) main();
