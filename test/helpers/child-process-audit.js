// Source audit: every child process a script starts runs with isolatedEnv().
//
// Bindings imported from node:child_process (named, aliased, default or
// namespace) may only be called: a named binding as `name(...)`, a module
// binding as `cp.method(...)`. Any other use (passing one as a value, .call or
// .apply, a computed member, a re-export, require or any dynamic import) is
// reported, as is any import of worker_threads or of createRequire. Each call
// must pass an options object whose only `env` property is isolatedEnv(...)
// or a const bound to isolatedEnv(...), with no spread after it; such a const
// may only appear as an `env` value and its name may not be bound anywhere
// else in the file. isolatedEnv must be the file's own top-level function and
// its only binding of that name. auditChildProcessClosure applies this to a
// script and every file its relative static imports reach, and reports any
// other import that is neither a Node builtin nor a declared dependency (a
// file URL, an absolute path, a self-reference to this package).

import * as acorn from 'acorn';
import { readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';

const CHILD_PROCESS_MODULES = new Set(['child_process', 'node:child_process']);
const WORKER_MODULES = new Set(['worker_threads', 'node:worker_threads']);
const MODULE_MODULES = new Set(['module', 'node:module']);

function children(node) {
	const out = [];
	for (const [key, value] of Object.entries(node)) {
		if (key === 'loc' || key === 'start' || key === 'end') continue;
		if (Array.isArray(value)) { for (const child of value) if (child && typeof child.type === 'string') out.push(child); }
		else if (value && typeof value.type === 'string') out.push(value);
	}
	return out;
}

function walk(node, visit, ancestors = []) {
	if (!node || typeof node.type !== 'string') return;
	visit(node, ancestors);
	for (const child of children(node)) walk(child, visit, [...ancestors, node]);
}

function boundNames(pattern, out = []) {
	if (!pattern) return out;
	if (pattern.type === 'Identifier') out.push(pattern.name);
	else if (pattern.type === 'AssignmentPattern') boundNames(pattern.left, out);
	else if (pattern.type === 'RestElement') boundNames(pattern.argument, out);
	else if (pattern.type === 'ArrayPattern') for (const element of pattern.elements) boundNames(element, out);
	else if (pattern.type === 'ObjectPattern') for (const property of pattern.properties) boundNames(property.value ?? property.argument, out);
	return out;
}

const isIsolatedCall = (node) => node?.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'isolatedEnv';

/**
 * @param {string} source
 * @returns {{ calls: number, problems: string[] }}
 */
export function auditChildProcesses(source) {
	const { calls, problems } = analyze(source);
	return { calls, problems };
}

/**
 * The audit of `entry` and of every file its relative static imports reach,
 * keyed by path relative to `root` with forward slashes.
 *
 * @param {string} entry absolute path
 * @param {string} root
 * @param {Iterable<string>} dependencies package names the scripts may import
 * @returns {Record<string, { calls: number, problems: string[] }>}
 */
export function auditChildProcessClosure(entry, root, dependencies) {
	const declared = new Set(dependencies);
	const builtins = new Set(builtinModules);
	const packageOf = (specifier) => specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');
	const results = {};
	const pending = [path.resolve(entry)];
	while (pending.length) {
		const file = pending.shift();
		const key = path.relative(root, file).split(path.sep).join('/');
		if (Object.hasOwn(results, key)) continue;
		const { calls, problems, relativeImports, externalImports } = analyze(readFileSync(file, 'utf8'));
		results[key] = { calls, problems };
		for (const specifier of relativeImports) {
			if (!/\.[cm]?js$/.test(specifier)) problems.push('relative import that is not a plain .js file path (an extension, query or hash): ' + specifier);
			else pending.push(path.resolve(path.dirname(file), specifier));
		}
		for (const specifier of externalImports) {
			// Some builtins exist only with the prefix (node:test, node:sqlite).
			const builtin = builtins.has(specifier) || (specifier.startsWith('node:') && builtins.has(specifier.slice(5)));
			// A dot segment walks a package specifier out of the package, onto a
			// local file the closure never audited; percent-encoding can spell one.
			if (!builtin && specifier.split('/').some((segment) => segment === '.' || segment === '..')) {
				problems.push('package import with a . or .. path segment: ' + specifier);
			} else if (!builtin && specifier.includes('%')) {
				problems.push('package import with a percent-encoded character: ' + specifier);
			} else if (!builtin && !declared.has(packageOf(specifier))) problems.push('import of neither a Node builtin nor a declared dependency: ' + specifier);
		}
	}
	return results;
}

function analyze(source) {
	const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
	const problems = [];
	const at = (node, what) => problems.push('line ' + node.loc.start.line + ': ' + what);
	const functions = new Set();
	const modules = new Set();
	const isolated = new Set();
	const bindings = new Map();
	const relativeImports = [];
	const externalImports = [];
	const declare = (names) => { for (const name of names) bindings.set(name, (bindings.get(name) ?? 0) + 1); };
	walk(ast, (node) => {
		if ((node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') &&
			node.source) (/^\.\.?\//.test(node.source.value) ? relativeImports : externalImports).push(node.source.value);
		if (node.type === 'ImportDeclaration') {
			const from = node.source.value;
			declare(node.specifiers.map((specifier) => specifier.local.name));
			if (WORKER_MODULES.has(from)) at(node, 'imports ' + from);
			if (MODULE_MODULES.has(from) && node.specifiers.some((specifier) => specifier.type !== 'ImportSpecifier' ||
				(specifier.imported.name ?? specifier.imported.value) === 'createRequire')) at(node, 'imports createRequire');
			if (!CHILD_PROCESS_MODULES.has(from)) return;
			for (const specifier of node.specifiers) {
				(specifier.type === 'ImportSpecifier' ? functions : modules).add(specifier.local.name);
			}
		}
		if ((node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') && node.source &&
			(CHILD_PROCESS_MODULES.has(node.source.value) || WORKER_MODULES.has(node.source.value))) at(node, 're-exports ' + node.source.value);
		if (node.type === 'ImportExpression') at(node, 'dynamic import');
		if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require') at(node, 'require()');
		if (node.type === 'VariableDeclarator') {
			declare(boundNames(node.id));
			if (node.id.type === 'Identifier' && isIsolatedCall(node.init)) isolated.add(node.id.name);
		}
		if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
			if (node.id && node.type === 'FunctionDeclaration') declare([node.id.name]);
			declare(node.params.flatMap((param) => boundNames(param)));
		}
		if (node.type === 'CatchClause' && node.param) declare(boundNames(node.param));
	});
	walk(ast, (node, ancestors) => {
		if (node.type === 'VariableDeclaration' && node.kind !== 'const' &&
			node.declarations.some((d) => d.id.type === 'Identifier' && isolated.has(d.id.name))) at(node, 'isolated env is not const');
	});
	for (const name of isolated) if (bindings.get(name) !== 1) problems.push(name + ': an isolated env name is bound more than once');
	const ownIsolatedEnv = ast.body.some((statement) => {
		const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
		return declaration?.type === 'FunctionDeclaration' && declaration.id?.name === 'isolatedEnv';
	}) && bindings.get('isolatedEnv') === 1;
	walk(ast, (node) => {
		if (isIsolatedCall(node) && !ownIsolatedEnv) at(node, "isolatedEnv is not this file's own top-level function");
	});

	let calls = 0;
	const checkOptions = (call) => {
		const options = call.arguments.filter((argument) => argument.type === 'ObjectExpression');
		const envProperties = options.flatMap((object) => object.properties.filter((property) =>
			property.type === 'Property' && (property.computed || (property.key.name ?? property.key.value) === 'env')));
		if (envProperties.length !== 1) return at(call, 'needs exactly one env property, found ' + envProperties.length);
		const [property] = envProperties;
		if (property.computed) return at(call, 'computed env key');
		const object = options.find((candidate) => candidate.properties.includes(property));
		if (object.properties.slice(object.properties.indexOf(property) + 1).some((later) => later.type === 'SpreadElement')) {
			return at(call, 'a spread after env can replace it');
		}
		const value = property.value;
		if (!(isIsolatedCall(value) || (value.type === 'Identifier' && isolated.has(value.name)))) at(call, 'env is not isolatedEnv()');
	};
	walk(ast, (node, ancestors) => {
		if (node.type !== 'Identifier') return;
		const parent = ancestors.at(-1);
		if (parent?.type === 'ImportSpecifier' || parent?.type === 'ImportDefaultSpecifier' || parent?.type === 'ImportNamespaceSpecifier') return;
		if (parent?.type === 'MemberExpression' && parent.property === node && !parent.computed) return;
		// A key, unless the shorthand `{ env }` shares one node for key and value.
		if (parent?.type === 'Property' && parent.key === node && parent.value !== node && !parent.computed) return;
		if (functions.has(node.name)) {
			if (parent?.type === 'CallExpression' && parent.callee === node) { calls++; checkOptions(parent); }
			else at(node, node.name + ' used other than as a direct call');
		} else if (modules.has(node.name)) {
			const call = ancestors.at(-2);
			if (parent?.type === 'MemberExpression' && parent.object === node && !parent.computed &&
				call?.type === 'CallExpression' && call.callee === parent) { calls++; checkOptions(call); }
			else at(node, node.name + ' used other than as cp.method(...)');
		} else if (isolated.has(node.name)) {
			const declaration = parent?.type === 'VariableDeclarator' && parent.id === node;
			const envValue = parent?.type === 'Property' && parent.value === node && !parent.computed && (parent.key.name ?? parent.key.value) === 'env';
			if (!declaration && !envValue) at(node, node.name + ' used other than as an env value');
		}
	});
	return { calls, problems, relativeImports, externalImports };
}
