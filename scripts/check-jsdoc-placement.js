#!/usr/bin/env node
/**
 * Guard that every JSDoc block sits on the declaration it documents.
 *
 * A JSDoc block attaches to the next token only. When a second JSDoc block
 * follows it with nothing in between, the first one documents nothing: editor
 * hover shows the wrong text (or none) and tsc's JS checking loses its @param
 * and @returns tags. Inserting a new declaration with its own doc between an
 * existing doc and its function is the usual way this happens.
 *
 * Two shapes are standalone by design and are not reported: a block that
 * declares a type of its own (@typedef or @callback), and a module overview,
 * i.e. a block that ends before the module's first statement other than an
 * import or re-export.
 *
 * @module scripts/check-jsdoc-placement
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import * as acorn from 'acorn';

const root = resolvePath(dirname(fileURLToPath(import.meta.url)), '..');

/** An import or a re-export: module wiring that can precede the overview. */
function isModuleLink(node) {
	return node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration' ||
		(node.type === 'ExportNamedDeclaration' && node.source != null);
}

/**
 * Report every JSDoc block in `source` that another JSDoc block directly follows.
 *
 * @param {string} source
 * @param {string} [file]
 * @returns {string[]} one `file:line: ...` entry per detached block
 */
export function analyze(source, file = '<source>') {
	/** @type {acorn.Comment[]} */
	const comments = [];
	const program = acorn.parse(source, {
		ecmaVersion: 'latest',
		sourceType: 'module',
		allowHashBang: true,
		onComment: comments
	});
	const firstCode = program.body.find((node) => !isModuleLink(node));
	const overviewEnd = firstCode === undefined ? source.length : firstCode.start;
	const detached = [];
	for (let i = 1; i < comments.length; i++) {
		const doc = comments[i - 1];
		const next = comments[i];
		// A parameter doc with a line comment right under it documents whatever
		// follows the comment, which is the shape a declaration inserted between
		// a doc and its function leaves when the insertion opens with a comment.
		if (doc.type === 'Block' && doc.value.startsWith('*') && next.type === 'Line' &&
			/@(param|returns?)\b/.test(doc.value) && source.slice(doc.end, next.start).trim() === '' && doc.end > overviewEnd) {
			const line = source.slice(0, doc.start).split('\n').length;
			detached.push(`${file}:${line}: JSDoc block with @param or @returns is followed by a line comment, so it documents what comes after that comment`);
			continue;
		}
		if (doc.type !== 'Block' || next.type !== 'Block') continue;
		if (!doc.value.startsWith('*') || !next.value.startsWith('*')) continue;
		if (source.slice(doc.end, next.start).trim() !== '') continue;
		if (/@(typedef|callback)\b/.test(doc.value)) continue;
		if (doc.end <= overviewEnd) continue;
		const line = source.slice(0, doc.start).split('\n').length;
		const summary = doc.value.split('\n')
			.map((text) => text.replace(/^\s*\*\s?/, '').trim())
			.find((text) => text !== '') ?? '';
		detached.push(`${file}:${line}: JSDoc block "${summary}" is followed by another JSDoc block, so it documents nothing`);
	}
	return detached;
}

/** Run the check over the source and script trees. Exit code is the result. */
function main() {
	const files = execFileSync(
		'git',
		['ls-files', '--cached', '--others', '--exclude-standard', 'src/*.js', 'scripts/*.js', 'scripts/*.mjs'],
		{ cwd: root, encoding: 'utf8' }
	)
		.split('\n')
		.map((line) => line.trim())
		.filter(Boolean)
		.filter((file, i, all) => all.indexOf(file) === i);

	let failures = 0;
	for (const file of files) {
		let problems;
		try {
			problems = analyze(readFileSync(resolvePath(root, file), 'utf8'), file);
		} catch (err) {
			failures++;
			console.error(`check-jsdoc-placement: ${file}: not checked, does not parse (${err.message})`);
			continue;
		}
		for (const problem of problems) {
			failures++;
			console.error(`check-jsdoc-placement: ${problem}`);
		}
	}
	if (failures > 0) {
		console.error(
			`check-jsdoc-placement: ${failures} problem(s). Move each block onto the declaration it ` +
			'documents, or merge the two blocks into one.'
		);
		process.exit(1);
	}
	console.log(`check-jsdoc-placement: ${files.length} files, every JSDoc block is attached`);
}

// Importable for its own test suite; only the CLI invocation runs the check.
if (process.argv[1] && resolvePath(process.argv[1]) === fileURLToPath(import.meta.url)) main();
