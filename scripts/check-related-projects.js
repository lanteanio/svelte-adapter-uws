#!/usr/bin/env node
/** Check documented extension imports and, when supplied, their sibling manifests. */
import MarkdownIt from 'markdown-it';
import ts from 'typescript';
import { isScriptEntry } from './script-entry.js';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const markdown = new MarkdownIt();
const extensions = 'svelte-adapter-uws-extensions';

function checkExampleImports(examples, errors) {
	for (const { type, content } of markdown.parse(examples, {})) {
		// Check fenced code and standalone declarations, ignoring prose about imports.
		if (type !== 'fence' && type !== 'code_block' && !(type === 'inline' && /^\s*(import|export)\b/.test(content))) continue;
		if (!content.includes(extensions) && !content.includes('createAdmissionControl')) continue;
		const file = ts.createSourceFile('example.ts', content, ts.ScriptTarget.Latest);
		if (type === 'inline' && file.parseDiagnostics.length) continue;
		for (const statement of file.statements) {
			if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
			const path = statement.moduleSpecifier?.text;
			if (path === extensions) errors.push('Reference examples import the nonexistent extensions root export');
			const bindings = statement.importClause?.namedBindings;
			if (bindings && ts.isNamedImports(bindings) && path !== extensions + '/admission' &&
				bindings.elements.some(item => (item.propertyName ?? item.name).text === 'createAdmissionControl')) {
				errors.push('Reference examples must import createAdmissionControl from the ./admission export');
			}
		}
	}
}

export function validateRelatedProjects({
	examples,
	extensionsPackage = null,
	realtimePackage = null
}) {
	const errors = [];
	if (typeof examples !== 'string') return ['Reference examples must be text'];
	if ((extensionsPackage === null) !== (realtimePackage === null)) {
		errors.push('both sibling manifests must be supplied together');
	}

	if (extensionsPackage !== null && realtimePackage !== null) {
		if (extensionsPackage.name !== 'svelte-adapter-uws-extensions') {
			errors.push('Expected the svelte-adapter-uws-extensions manifest');
		}
		if (realtimePackage.name !== 'svelte-realtime') {
			errors.push('Expected the svelte-realtime manifest');
		}
		if (!extensionsPackage.exports?.['./admission']) {
			errors.push('svelte-adapter-uws-extensions must export ./admission');
		}
	}

	checkExampleImports(examples, errors);
	return errors;
}

function valueAfter(argv, flag) {
	const index = argv.indexOf(flag);
	if (index === -1) return null;
	if (index === argv.length - 1 || argv[index + 1].startsWith('--')) {
		throw new Error(flag + ' requires a path');
	}
	if (argv.indexOf(flag, index + 1) !== -1) throw new Error(flag + ' may appear only once');
	return argv[index + 1];
}

function readPackage(path) {
	const absolute = resolve(path);
	try {
		const manifest = JSON.parse(readFileSync(absolute, 'utf8'));
		if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
			throw new Error('expected a package object');
		}
		return manifest;
	} catch (error) {
		throw new Error('could not read package manifest ' + absolute + ': ' + error.message);
	}
}

function main() {
	const argv = process.argv.slice(2);
	const allowed = new Set(['--extensions-package', '--realtime-package']);
	for (let index = 0; index < argv.length; index += 2) {
		if (!allowed.has(argv[index])) throw new Error('unknown argument: ' + argv[index]);
		if (index + 1 >= argv.length) throw new Error(argv[index] + ' requires a path');
	}
	const extensionsPath = valueAfter(argv, '--extensions-package');
	const realtimePath = valueAfter(argv, '--realtime-package');
	const extensionsPackage = extensionsPath === null ? null : readPackage(extensionsPath);
	const realtimePackage = realtimePath === null ? null : readPackage(realtimePath);
	const errors = validateRelatedProjects({
		examples: ['README.md', 'docs/adapter-options.md', 'docs/plugins.md'].map(path => readFileSync(resolve(root, path), 'utf8')).join('\n\n'),
		extensionsPackage,
		realtimePackage
	});
	if (errors.length > 0) throw new Error(errors.join('\n- '));
	console.log(
		extensionsPackage === null
			? 'related projects: documented imports valid'
			: 'related projects: sibling manifests, exports and documented imports valid'
	);
}

if (isScriptEntry(import.meta.url)) {
	try {
		main();
	} catch (error) {
		console.error('related projects check failed:\n- ' + error.message);
		process.exitCode = 1;
	}
}
