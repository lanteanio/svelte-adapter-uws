#!/usr/bin/env node
// Type-check the package as an importing app does, with checkJs on and strict
// off. Every public subpath must resolve to declarations alone: a subpath that
// reaches JavaScript shows its errors to every app that checks through a linked
// or workspace copy. The source files below are the ones apps also import by
// path, and everything they import must be free of errors.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url)).replaceAll('\\', '/');
const { name, exports } = JSON.parse(readFileSync(root + 'package.json', 'utf8'));
const byPath = ['src/runtime/utils/upgrade-admission.js'];
const entry = root + 'consumer.ts';
const source = Object.keys(exports).filter((key) => !key.endsWith('.json'))
	.map((key) => `import ${JSON.stringify(name + key.slice(1))};`).join('\n');
/** @type {ts.CompilerOptions} */
const options = {
	noEmit: true, allowJs: true, checkJs: true, skipLibCheck: true, strict: false,
	target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
	noUncheckedSideEffectImports: true, types: ['node'], typeRoots: [root + 'node_modules/@types']
};
const host = ts.createCompilerHost(options);
const { fileExists, readFile, getSourceFile } = host;
host.fileExists = (file) => file === entry || fileExists(file);
host.readFile = (file) => file === entry ? source : readFile(file);
host.getSourceFile = (file, language, ...rest) => file === entry
	? ts.createSourceFile(file, source, language) : getSourceFile(file, language, ...rest);

const publicProgram = ts.createProgram([entry], options, host);
const problems = publicProgram.getSourceFiles().map((file) => file.fileName)
	.filter((file) => file.startsWith(root) && file.endsWith('.js') && !file.includes('/node_modules/'))
	.map((file) => 'a public subpath reaches the JavaScript file ' + file.slice(root.length));
const sources = ts.createProgram(byPath.map((file) => root + file), options, host);
for (const program of [publicProgram, sources]) {
	for (const { file, start, messageText } of ts.getPreEmitDiagnostics(program)) {
		const where = file ? file.fileName.replace(root, '') + ':' + (file.getLineAndCharacterOfPosition(start).line + 1) + ' ' : '';
		problems.push(where + ts.flattenDiagnosticMessageText(messageText, ' '));
	}
}
if (problems.length > 0) {
	console.error('check-consumer-types: apps that type-check through this package would see:\n  ' + problems.join('\n  '));
	process.exit(1);
}
console.log('check-consumer-types: every public subpath and ' + byPath.join(', ') + ' type-check in an app.');
