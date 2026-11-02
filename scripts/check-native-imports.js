import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'acorn';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function literal(node) {
	if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
	if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
	if (node?.type === 'BinaryExpression' && node.operator === '+') {
		const left = literal(node.left); const right = literal(node.right);
		if (left !== null && right !== null) return left + right;
	}
	return null;
}

function property(node) {
	return node?.computed ? literal(node.property) : node?.property?.name;
}

/** Bare native requests must never bypass the package-local verified loader. */
export function nativeImports(source) {
	const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true, locations: true });
	const found = [];
	const loaders = new Set(['require', 'req']);
	const createLoaders = new Set(['createRequire']);
	const moduleNamespaces = new Set();
	const nodes = [];
	const walk = node => {
		if (!node || typeof node.type !== 'string') return;
		nodes.push(node);
		for (const [key, value] of Object.entries(node)) {
			if (key === 'loc') continue;
			if (Array.isArray(value)) value.forEach(walk);
			else if (value && typeof value === 'object') walk(value);
		}
	};
	walk(ast);
	for (const node of nodes) {
		if (node.type === 'ImportDeclaration' && (node.source.value === 'node:module' || node.source.value === 'module')) {
			for (const spec of node.specifiers) {
				if (spec.type === 'ImportSpecifier' && spec.imported?.name === 'createRequire') createLoaders.add(spec.local.name);
				else if (spec.type === 'ImportDefaultSpecifier' || spec.type === 'ImportNamespaceSpecifier') moduleNamespaces.add(spec.local.name);
			}
		}
	}
	const isCreateRequireCall = (expr) => expr?.type === 'CallExpression' && (
		createLoaders.has(expr.callee?.name) ||
		(expr.callee?.type === 'MemberExpression' && property(expr.callee) === 'createRequire' && moduleNamespaces.has(expr.callee.object?.name))
	);
	for (const node of nodes) {
		if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && isCreateRequireCall(node.init)) loaders.add(node.id.name);
	}
	const take = (node, specifier) => {
		const value = literal(specifier);
		if (value !== null && /^uwebsockets\.js(?:\/|$)/i.test(value)) found.push({ specifier: value, line: node.loc.start.line });
	};
	for (const node of nodes) {
		if (['ImportDeclaration', 'ExportAllDeclaration', 'ExportNamedDeclaration', 'ImportExpression'].includes(node.type)) take(node, node.source);
		if (node.type !== 'CallExpression') continue;
		const callee = node.callee;
		if (loaders.has(callee?.name) ||
			(callee?.type === 'MemberExpression' && property(callee) === 'resolve' && (
				loaders.has(callee.object?.name) ||
				isCreateRequireCall(callee.object) ||
				(callee.object?.type === 'MetaProperty' && callee.object.meta?.name === 'import' && callee.object.property?.name === 'meta')
			)) ||
			isCreateRequireCall(callee)) take(node, node.arguments[0]);
	}
	return found;
}

/** Inspect all product source and maintenance scripts, including generated-runtime inputs. */
export function checkNativeImports(directory = root) {
	const failures = [];
	const visit = relative => {
		for (const entry of readdirSync(join(directory, relative), { withFileTypes: true })) {
			const path = relative + '/' + entry.name;
			if (entry.isDirectory()) visit(path);
			else if (/\.(?:js|mjs|cjs)$/.test(entry.name)) {
				for (const item of nativeImports(readFileSync(join(directory, path), 'utf8'))) failures.push({ path, ...item });
			}
		}
	};
	for (const relative of ['src', 'scripts']) visit(relative);
	return failures;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const failures = checkNativeImports();
	for (const failure of failures) console.error(failure.path + ':' + failure.line + ': native request must use the verified package-local loader: ' + failure.specifier);
	if (failures.length) process.exitCode = 1;
	else console.log('check-native-imports: product native requests use the verified loader.');
}
