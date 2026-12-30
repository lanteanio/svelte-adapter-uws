#!/usr/bin/env node
/**
 * Classify, compile, type-check, and execution-gate every fenced code block in
 * the package README and its extracted reference guides.
 *
 * Classifications and channels:
 *   executed  / packed-runtime    - self-contained JS/TS; executed against the
 *                                   packed tarball by test/packed-readme-examples.test.js
 *   syntax    / acorn|typescript|svelte|json|yaml
 *                                 - compiled or type-checked on every check but
 *                                   not standalone-executable (see reasons below)
 *   tutorial  / app-context       - imports application context ($lib, $env,
 *                                   $app, virtual:, relative paths, or other
 *                                   non-package non-builtin modules); compiled
 *                                   and API-checked, never copy-paste runnable
 *   fragment  / reviewed-fragment - does not parse standalone; requires an
 *                                   explicit marker with a reason
 *   command   / manual-command    - shell commands (bash, sh, PowerShell)
 *   config    / manual-config     - configuration files (proxies, dockerfile, ini)
 *   output    / reviewed-output   - console/log output samples (plain, text)
 *
 * Reason vocabulary for blocks that cannot execute standalone:
 *   app-context            - imports the surrounding application or framework
 *   browser-component      - Svelte component; requires a browser mount
 *   ambient-identifiers    - references identifiers supplied by surrounding
 *                            prose context (listed per block)
 *   no-runtime-code        - no runtime statements to execute
 *   external-service       - via a no-run marker; needs e.g. a database
 *   requires-browser       - via a no-run marker; needs browser-only globals
 *
 * Fence markers (an HTML comment on the line directly above a fence):
 *   <!-- doc-code: fragment reason="why this cannot parse standalone" -->
 *   <!-- doc-code: ambient names="locals,event" -->   (TS ambient declarations)
 *   <!-- doc-code: no-run reason="external-service: redis" -->
 *
 * A parse failure requires a fragment marker. Adding "run" after the language
 * on a fence requires the example to remain standalone and executable.
 *
 * The js, ts and svelte examples in the type comments of src are read as
 * well, for their imports and names only: some are excerpts that do not parse alone.
 */
import { isScriptEntry } from './script-entry.js';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as acorn from 'acorn';
import MarkdownIt from 'markdown-it';
import { compile as compileSvelte } from 'svelte/compiler';
import ts from 'typescript';
import { parse as parseYaml } from 'yaml';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const markdown = new MarkdownIt({ html: true, linkify: true, typographer: false });
const documents = [
	'README.md',
	'docs/adapter-options.md',
	'docs/authentication.md',
	'docs/client.md',
	'docs/clustering.md',
	'docs/coalesced-delivery.md',
	'docs/development.md',
	'docs/docker.md',
	'docs/environment.md',
	'docs/hooks.md',
	'docs/http.md',
	'docs/installation.md',
	'docs/performance.md',
	'docs/platform.md',
	'docs/plugins.md',
	'docs/seeding.md',
	'docs/smooth-authority.md',
	'docs/svelte-4.md',
	'docs/testing.md',
	'docs/todo.md',
	'docs/troubleshooting.md',
	'docs/tuning.md',
	'docs/websocket.md'
];
const COMPILER_CHANNEL = new Map([
	['js', 'acorn'],
	['ts', 'typescript'],
	['svelte', 'svelte'],
	['json', 'json'],
	['yaml', 'yaml']
]);
const LANGUAGE_ALIASES = new Map([
	['javascript', 'js'],
	['typescript', 'ts'],
	['yml', 'yaml'],
	['shell', 'sh'],
	['text', 'plain']
]);
const COMMAND_LANGUAGES = new Set(['bash', 'sh', 'powershell']);
const CONFIG_LANGUAGES = new Set(['dockerfile', 'ini', 'nginx']);
const OUTPUT_LANGUAGES = new Set(['plain']);
const PACKED_VERIFICATION = 'test/packed-readme-examples.test.js';
const NODE_BUILTINS = new Set(builtinModules);
const MARKER_PATTERN = /^<!--\s*doc-code:\s*([a-z-]+)((?:\s+[a-z]+="[^"]*")*)\s*-->$/;
const MARKER_DIRECTIVES = new Map([
	['fragment', ['reason']],
	['ambient', ['names']],
	['no-run', ['reason']]
]);
const NO_RUN_VOCABULARY = ['external-service', 'requires-browser', 'app-context'];

/**
 * Standard globals a runnable block may reference. Pinned explicitly (rather
 * than read from globalThis) so classification is deterministic across Node
 * versions. Node-runnable names only: browser-only globals (window, document,
 * localStorage, ...) are deliberately absent, so a block using them is not
 * classed runnable.
 */
const STANDARD_AMBIENT = new Set([
	'console', 'JSON', 'Math', 'Date', 'URL', 'URLSearchParams', 'URLPattern',
	'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'setImmediate',
	'clearImmediate', 'queueMicrotask', 'structuredClone', 'crypto', 'fetch',
	'performance', 'process', 'Buffer', 'TextEncoder', 'TextDecoder',
	'AbortController', 'AbortSignal', 'Promise', 'Symbol', 'Object', 'Array',
	'String', 'Number', 'Boolean', 'BigInt', 'Map', 'Set', 'WeakMap', 'WeakSet',
	'WeakRef', 'FinalizationRegistry', 'Proxy', 'Reflect', 'RegExp', 'Error',
	'TypeError', 'RangeError', 'SyntaxError', 'EvalError', 'ReferenceError',
	'URIError', 'AggregateError', 'Function', 'ArrayBuffer', 'SharedArrayBuffer',
	'DataView', 'Atomics', 'Int8Array', 'Uint8Array', 'Uint8ClampedArray',
	'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array',
	'Float64Array', 'BigInt64Array', 'BigUint64Array', 'Intl', 'globalThis',
	'undefined', 'NaN', 'Infinity', 'isNaN', 'isFinite', 'parseInt',
	'parseFloat', 'encodeURIComponent', 'decodeURIComponent', 'encodeURI',
	'decodeURI', 'atob', 'btoa', 'Blob', 'File', 'FormData', 'Headers',
	'Request', 'Response', 'Event', 'EventTarget', 'MessageChannel',
	'MessagePort', 'MessageEvent', 'BroadcastChannel', 'ReadableStream',
	'WritableStream', 'TransformStream', 'CompressionStream',
	'DecompressionStream', 'DOMException', 'reportError'
]);

/** Universal object-protocol members exempt from the declaration-text check. */
const UNIVERSAL_MEMBERS = new Set([
	'then', 'catch', 'finally', 'toString', 'valueOf', 'call', 'apply', 'bind',
	'hasOwnProperty', 'name', 'length', 'constructor'
]);

function normalized(source) {
	return source.replace(/\r\n?/g, '\n');
}

function languageOf(info) {
	const language = info.trim().split(/\s+/, 1)[0].toLowerCase() || 'plain';
	return LANGUAGE_ALIASES.get(language) || language;
}

let cachedPackage = null;
function packageMeta(rootDirectory) {
	if (rootDirectory === root && cachedPackage) return cachedPackage;
	const meta = JSON.parse(readFileSync(join(rootDirectory, 'package.json'), 'utf8'));
	if (rootDirectory === root) cachedPackage = meta;
	return meta;
}

function parseMarkerLine(line) {
	const trimmed = line.replace(/^[>\s]+/, '').trim();
	const match = MARKER_PATTERN.exec(trimmed);
	if (!match) return trimmed.includes('doc-code:') ? { error: 'malformed doc-code marker: ' + trimmed } : null;
	const directive = match[1];
	const expected = MARKER_DIRECTIVES.get(directive);
	if (!expected) return { error: 'unknown doc-code directive: ' + directive };
	const attributes = {};
	for (const pair of match[2].matchAll(/([a-z]+)="([^"]*)"/g)) attributes[pair[1]] = pair[2];
	for (const required of expected) {
		if (!attributes[required] || !attributes[required].trim()) {
			return { error: 'doc-code ' + directive + ' marker requires ' + required + '="..."' };
		}
	}
	return { directive, attributes };
}

/**
 * @param {string} source
 * @param {string} document
 */
export function inventoryMarkdown(source, document = 'README.md') {
	const text = normalized(source);
	const lines = text.split('\n');
	const tokens = markdown.parse(text, {});
	const headings = [];
	const blocks = [];
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		if (token.type === 'heading_open') {
			const level = Number(token.tag.slice(1));
			headings.length = level;
			headings[level - 1] = tokens[index + 1]?.content?.trim() || token.tag;
			continue;
		}
		if (token.type !== 'fence') continue;
		const language = languageOf(token.info);
		const flags = token.info.trim().split(/\s+/).slice(1);
		const fenceLine = token.map?.[0] || 0;
		const marker = fenceLine > 0 ? parseMarkerLine(lines[fenceLine - 1] || '') : null;
		blocks.push({
			document,
			mustRun: flags.includes('run'),
			unknownFlag: flags.find(flag => flag !== 'run'),
			language,
			line: fenceLine + 1,
			section: headings.filter(Boolean).join(' > ') || 'Document',
			content: normalized(token.content),
			marker
		});
	}
	return blocks;
}

function diagnosticText(diagnostic) {
	return ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ');
}

function transpileTs(content) {
	return ts.transpileModule(content, {
		compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
	}).outputText;
}

/** Return null when a standalone block parses, otherwise its first error. */
export function syntaxProblem(block) {
	try {
		if (block.language === 'js') {
			acorn.parse(block.content, {
				ecmaVersion: 'latest',
				sourceType: 'module',
				allowHashBang: true
			});
		} else if (block.language === 'ts') {
			const result = ts.transpileModule(block.content, {
				compilerOptions: {
					target: ts.ScriptTarget.ES2022,
					module: ts.ModuleKind.ESNext
				},
				fileName: 'readme-snippet.ts',
				reportDiagnostics: true
			});
			const error = result.diagnostics?.find((item) => item.category === ts.DiagnosticCategory.Error);
			if (error) return diagnosticText(error);
			acorn.parse(result.outputText, { ecmaVersion: 'latest', sourceType: 'module' });
		} else if (block.language === 'svelte') {
			compileSvelte(block.content, { filename: 'README-snippet.svelte', generate: false });
		} else if (block.language === 'json') {
			JSON.parse(block.content);
		} else if (block.language === 'yaml') {
			parseYaml(block.content, { uniqueKeys: true });
		}
		return null;
	} catch (error) {
		return error instanceof Error ? error.message.split('\n', 1)[0] : String(error);
	}
}

// ---------------------------------------------------------------------------
// Static module analysis (imports + free identifiers) for the runnable gate.
// ---------------------------------------------------------------------------

// Bind only this module. Package imports are checked against the public
// declarations separately, and no ambient names from the checkout should
// change which examples run.
function bindExample(file) {
	const options = {
		noResolve: true,
		noLib: true,
		types: [],
		module: ts.ModuleKind.ESNext
	};
	const host = ts.createCompilerHost(options);
	host.getSourceFile = name => name === file.fileName ? file : undefined;
	host.resolveModuleNameLiterals = literals => literals.map(() => ({ resolvedModule: undefined }));
	return ts.createProgram([file.fileName], options, host).getTypeChecker();
}

function isReference(node) {
	const parent = node.parent;
	if (ts.isShorthandPropertyAssignment(parent)) return true;
	if (parent.name === node || parent.propertyName === node) return false;
	return !ts.isLabeledStatement(parent) && !ts.isBreakStatement(parent) && !ts.isContinueStatement(parent);
}

function isRuntimeStatement(statement) {
	if (ts.isEmptyStatement(statement)) return false;
	if (ts.isExpressionStatement(statement) && ts.isStringLiteral(statement.expression)) return false;
	// Transpiling type declarations can leave an empty export.
	if (ts.isExportDeclaration(statement) && !statement.moduleSpecifier && statement.exportClause &&
		ts.isNamedExports(statement.exportClause) && !statement.exportClause.elements.length) return false;
	return true;
}

export function analyzeModule(block) {
	const source = block.language === 'ts' ? transpileTs(block.content) : block.content;
	const file = ts.createSourceFile('example.ts', source, ts.ScriptTarget.Latest, true);
	const checker = bindExample(file);
	const imports = [];
	const free = new Set();
	let dynamicImport = false;
	function visit(node) {
		if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
			imports.push(node.moduleSpecifier.text);
		} else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
			const [specifier] = node.arguments;
			if (specifier && ts.isStringLiteralLike(specifier)) imports.push(specifier.text);
			else dynamicImport = true;
		} else if (ts.isIdentifier(node) && isReference(node) && !STANDARD_AMBIENT.has(node.text) &&
			!checker.resolveName(node.text, node, ts.SymbolFlags.Value, false)) {
			free.add(node.text);
		}
		ts.forEachChild(node, visit);
	}
	visit(file);
	return { imports, free: [...free].sort(), dynamicImport, hasRuntimeCode: file.statements.some(isRuntimeStatement) };
}

function isPackageSpecifier(specifier, packageName) {
	return specifier === packageName || specifier.startsWith(packageName + '/');
}

function isBuiltinSpecifier(specifier) {
	return specifier.startsWith('node:') || NODE_BUILTINS.has(specifier);
}

function splitSpecifiers(imports, packageName) {
	const appContext = [];
	for (const specifier of imports) {
		if (isPackageSpecifier(specifier, packageName) || isBuiltinSpecifier(specifier)) continue;
		appContext.push(specifier);
	}
	return { appContext };
}

// ---------------------------------------------------------------------------
// Package declaration surface (existence of imports, and of member accesses).
// ---------------------------------------------------------------------------

function declarationTarget(pkg, specifier) {
	const key = specifier === pkg.name
		? '.'
		: specifier.startsWith(pkg.name + '/') ? './' + specifier.slice(pkg.name.length + 1) : null;
	if (key === null) return null;
	const exported = pkg.exports?.[key];
	if (typeof exported === 'string') return exported;
	return exported?.types || null;
}

function declarationExports(source, valuesOnly = false) {
	const file = ts.createSourceFile('package-entry.d.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
	const names = new Set();
	let hasDefault = false;
	const exported = (statement) => statement.modifiers?.some((modifier) =>
		modifier.kind === ts.SyntaxKind.ExportKeyword
	);
	for (const statement of file.statements) {
		if (ts.isExportAssignment(statement)) {
			hasDefault = true;
			continue;
		}
		if (ts.isExportDeclaration(statement) && statement.exportClause &&
			ts.isNamedExports(statement.exportClause)) {
			for (const element of statement.exportClause.elements) {
				if (!valuesOnly || !(statement.isTypeOnly || element.isTypeOnly)) names.add(element.name.text);
			}
			continue;
		}
		if (!exported(statement)) continue;
		if (valuesOnly && (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement))) continue;
		if (statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) {
			hasDefault = true;
			if (valuesOnly) continue;
		}
		if (statement.name?.text) names.add(statement.name.text);
		if (ts.isVariableStatement(statement)) {
			for (const declaration of statement.declarationList.declarations) {
				if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text);
			}
		}
	}
	return { names, hasDefault };
}

function scriptSource(block) {
	if (block.language !== 'svelte') return block.content;
	return [...block.content.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
		.map((match) => match[1])
		.join('\n');
}

/**
 * The declaration text behind a package specifier, including the transitive
 * closure of relative .d.ts files it imports or re-exports, so a member
 * declared one file over still counts as present.
 */
function declarationClosureText(specifier, rootDirectory) {
	const pkg = packageMeta(rootDirectory);
	const target = declarationTarget(pkg, specifier);
	if (target === null) return null;
	const entry = join(rootDirectory, target.replace(/^\.\//, ''));
	if (!existsSync(entry)) return null;
	const visited = new Set();
	const queue = [entry];
	let text = '';
	while (queue.length) {
		const path = queue.pop();
		if (visited.has(path)) continue;
		visited.add(path);
		if (!existsSync(path)) continue;
		const source = readFileSync(path, 'utf8');
		text += source + '\n';
		const base = dirname(path);
		for (const match of source.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
			const relative = match[1];
			const candidates = [
				join(base, relative),
				join(base, relative.replace(/\.js$/, '.d.ts')),
				join(base, relative + '.d.ts'),
				join(base, relative, 'index.d.ts')
			];
			const found = candidates.find((candidate) => candidate.endsWith('.d.ts') && existsSync(candidate));
			if (found) queue.push(found);
		}
	}
	return text;
}

/** Verify imports from this package against the declaration behind exports. */
export function packageImportProblems(block, rootDirectory = root) {
	const pkg = packageMeta(rootDirectory);
	const source = scriptSource(block);
	if (!source.trim()) return [];
	const file = ts.createSourceFile('README-imports.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
	const problems = [];
	for (const statement of file.statements) {
		if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
		const specifier = statement.moduleSpecifier.text;
		if (!isPackageSpecifier(specifier, pkg.name)) continue;
		const target = declarationTarget(pkg, specifier);
		if (target === null) {
			problems.push('package subpath is not exported: ' + specifier);
			continue;
		}
		const declarationPath = join(rootDirectory, target.replace(/^\.\//, ''));
		if (!existsSync(declarationPath)) {
			problems.push('package declaration is missing for ' + specifier + ': ' + target);
			continue;
		}
		const available = declarationExports(readFileSync(declarationPath, 'utf8'));
		const clause = statement.importClause;
		if (!clause) continue;
		if (clause.name && !available.hasDefault) {
			problems.push(specifier + ' has no declared default export');
		}
		if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
			for (const element of clause.namedBindings.elements) {
				const imported = (element.propertyName || element.name).text;
				if (!available.names.has(imported)) {
					problems.push(specifier + ' has no declared export ' + imported);
				}
			}
		}
	}
	return problems;
}

/**
 * A namespace exposes the values exported by its entry point. Properties
 * of individual imports can also come from referenced declarations.
 */
export function memberSurfaceProblems(block, rootDirectory = root) {
	const pkg = packageMeta(rootDirectory);
	const source = scriptSource(block);
	if (!source.trim()) return [];
	const file = ts.createSourceFile('README-members.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
	const bindings = new Map();
	let checker;
	for (const statement of file.statements) {
		if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
		const specifier = statement.moduleSpecifier.text;
		const clause = statement.importClause;
		if (!clause || !isPackageSpecifier(specifier, pkg.name)) continue;
		checker ??= bindExample(file);
		const bind = (name, namespace) => {
			const symbol = checker.getSymbolAtLocation(name);
			if (symbol) bindings.set(symbol, { specifier, namespace, typeOnly: clause.isTypeOnly, members: new Set() });
		};
		if (clause.name) bind(clause.name, false);
		if (clause.namedBindings) {
			if (ts.isNamespaceImport(clause.namedBindings)) bind(clause.namedBindings.name, true);
			else for (const element of clause.namedBindings.elements) bind(element.name, false);
		}
	}
	if (bindings.size === 0) return [];
	const record = (expression, member) => {
		const name = ts.skipOuterExpressions(expression);
		if (!ts.isIdentifier(name)) return;
		const binding = bindings.get(checker.getSymbolAtLocation(name));
		if (!binding || (!binding.namespace && UNIVERSAL_MEMBERS.has(member))) return;
		binding.members.add(member);
	};
	const recordLiteral = (expression, key) => {
		const literal = ts.skipOuterExpressions(key);
		if (ts.isStringLiteralLike(literal)) record(expression, literal.text);
	};
	const visit = (node) => {
		if (ts.isPropertyAccessExpression(node)) {
			record(node.expression, node.name.text);
		} else if (ts.isElementAccessExpression(node)) {
			recordLiteral(node.expression, node.argumentExpression);
		} else if (ts.isVariableDeclaration(node) && node.initializer && ts.isObjectBindingPattern(node.name)) {
			for (const element of node.name.elements) {
				if (element.dotDotDotToken) continue;
				const property = element.propertyName || element.name;
				if (ts.isIdentifier(property) || ts.isStringLiteralLike(property)) {
					record(node.initializer, property.text);
				} else if (ts.isComputedPropertyName(property)) {
					recordLiteral(node.initializer, property.expression);
				}
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(file);
	const problems = [];
	for (const { specifier, namespace, typeOnly, members } of bindings.values()) {
		if (!members.size) continue;
		if (namespace && typeOnly) {
			problems.push(specifier + ' namespace was imported only as a type');
			continue;
		}
		let text, exports;
		if (namespace) {
			const target = declarationTarget(pkg, specifier);
			if (target === null || !existsSync(join(rootDirectory, target))) continue;
			exports = declarationExports(readFileSync(join(rootDirectory, target), 'utf8'), true);
		} else {
			text = declarationClosureText(specifier, rootDirectory);
			if (text === null) continue; // packageImportProblems already reports it
		}
		for (const member of [...members].sort()) {
			const found = exports
				? exports.names.has(member) || (member === 'default' && exports.hasDefault)
				: new RegExp('\\b' + member.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b').test(text);
			if (!found) {
				problems.push(specifier + ' declaration does not mention member ' + member);
			}
		}
	}
	return problems;
}

// ---------------------------------------------------------------------------
// Real TypeScript checking for the 'typescript' channel.
// ---------------------------------------------------------------------------

/**
 * Type-check a TS block with a real program: package imports resolve to this
 * repo's own .d.ts files, node builtins to @types/node, third-party modules to
 * node_modules. Ambient identifiers a block legitimately gets from app context
 * must be declared via <!-- doc-code: ambient names="..." -->; tutorial blocks
 * may import unresolvable app modules, which are shimmed as any.
 */
export function typeCheckProblem(block, { ambientNames = [], tutorial = false } = {}, rootDirectory = root, context = {}) {
	const pkg = packageMeta(rootDirectory);
	const virtualDirectory = join(rootDirectory, '.doc-code-virtual');
	const blockPath = join(virtualDirectory, 'block.ts');
	const ambientPath = join(virtualDirectory, 'ambient.d.ts');
	const virtualFiles = new Map([[normalizePath(blockPath), block.content]]);
	if (ambientNames.length) {
		virtualFiles.set(
			normalizePath(ambientPath),
			ambientNames.map((name) => 'declare const ' + name + ': any;').join('\n') + '\n'
		);
	}
	const options = {
		strict: true,
		noEmit: true,
		skipLibCheck: true,
		target: ts.ScriptTarget.ES2022,
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		esModuleInterop: true,
		types: existsSync(join(rootDirectory, 'node_modules', '@types', 'node')) ? ['node'] : [],
		lib: ['lib.es2023.d.ts', 'lib.dom.d.ts']
	};
	const host = ts.createCompilerHost(options, true);
	const realFileExists = host.fileExists.bind(host);
	const realReadFile = host.readFile.bind(host);
	host.fileExists = (path) => virtualFiles.has(normalizePath(path)) || realFileExists(path);
	host.readFile = (path) => virtualFiles.get(normalizePath(path)) ?? realReadFile(path);
	const realGetSourceFile = host.getSourceFile.bind(host);
	host.getSourceFile = (path, languageVersionOrOptions, onError, shouldCreate) => {
		const virtual = virtualFiles.get(normalizePath(path));
		if (virtual !== undefined) {
			return ts.createSourceFile(path, virtual, languageVersionOrOptions, true, ts.ScriptKind.TS);
		}
		// A check reads the same disk declarations for each fence. Only
		// reuse those parsed declarations within that check. The fence,
		// its ambient declarations and tutorial shims are always fresh.
		if (!shouldCreate) {
			const cached = context.previousProgram?.getSourceFile(path);
			if (cached && cached.isDeclarationFile && !normalizePath(path).startsWith(normalizePath(virtualDirectory) + '/')) {
				return cached;
			}
		}
		return realGetSourceFile(path, languageVersionOrOptions, onError, shouldCreate);
	};
	let shimCounter = 0;
	host.resolveModuleNameLiterals = (literals, containingFile, redirected, compilerOptions) => literals.map((literal) => {
		const specifier = literal.text;
		if (isPackageSpecifier(specifier, pkg.name)) {
			const target = declarationTarget(pkg, specifier);
			if (target !== null) {
				const declarationPath = join(rootDirectory, target.replace(/^\.\//, ''));
				if (existsSync(declarationPath)) {
					return {
						resolvedModule: {
							resolvedFileName: declarationPath,
							extension: ts.Extension.Dts,
							isExternalLibraryImport: false
						}
					};
				}
			}
			return { resolvedModule: undefined };
		}
		const resolved = ts.resolveModuleName(specifier, containingFile, compilerOptions, host, undefined, redirected);
		if (resolved.resolvedModule) return { resolvedModule: resolved.resolvedModule };
		if (tutorial) {
			const shimPath = join(virtualDirectory, 'shim-' + shimCounter++ + '.d.ts');
			virtualFiles.set(normalizePath(shimPath), tutorialShim(block.content, specifier));
			return {
				resolvedModule: {
					resolvedFileName: shimPath,
					extension: ts.Extension.Dts,
					isExternalLibraryImport: true
				}
			};
		}
		return { resolvedModule: undefined };
	});
	const rootNames = [blockPath];
	if (ambientNames.length) rootNames.push(ambientPath);
	const program = ts.createProgram({ rootNames, options, host, oldProgram: context.previousProgram });
	context.previousProgram = program;
	const blockSource = program.getSourceFile(blockPath);
	const diagnostics = [
		...program.getSyntacticDiagnostics(blockSource),
		...program.getSemanticDiagnostics(blockSource)
	].filter((item) => item.category === ts.DiagnosticCategory.Error);
	if (!diagnostics.length) return null;
	const first = diagnostics[0];
	let position = '';
	if (first.file && typeof first.start === 'number') {
		const where = first.file.getLineAndCharacterOfPosition(first.start);
		position = ' (' + (where.line + 1) + ':' + (where.character + 1) + ')';
	}
	return 'TS' + first.code + position + ': ' + diagnosticText(first);
}

function normalizePath(path) {
	return path.replace(/\\/g, '/').toLowerCase();
}

function tutorialShim(blockContent, specifier) {
	const file = ts.createSourceFile('shim-scan.ts', blockContent, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
	for (const statement of file.statements) {
		if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
		if (statement.moduleSpecifier.text !== specifier) continue;
		const clause = statement.importClause;
		if (!clause) return 'export {};\n';
		if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
			return 'declare const shim: any;\nexport = shim;\n';
		}
		const lines = [];
		if (clause.name) lines.push('declare const shimDefault: any;', 'export default shimDefault;');
		if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
			for (const element of clause.namedBindings.elements) {
				lines.push('export const ' + (element.propertyName || element.name).text + ': any;');
			}
		}
		return lines.join('\n') + '\n';
	}
	return 'export {};\n';
}

// ---------------------------------------------------------------------------
// Classification.
// ---------------------------------------------------------------------------

/**
 * Classify one inventoried block. Returns { record } on success or
 * { errors: [...] } when the block cannot be classified without human action
 * (unmarked parse failure, marker misuse, unknown language).
 */
export function classifyBlock(block, rootDirectory = root) {
	const pkg = packageMeta(rootDirectory);
	const where = block.document + ':' + block.line;
	const marker = block.marker;
	if ((block.language === 'js' || block.language === 'ts') && block.unknownFlag) {
		return { errors: [where + ': unknown fence flag ' + block.unknownFlag + ' (expected run)'] };
	}
	if (marker?.error) return { errors: [where + ': ' + marker.error] };
	if (COMMAND_LANGUAGES.has(block.language)) {
		return { record: { classification: 'command', channel: 'manual-command' } };
	}
	if (CONFIG_LANGUAGES.has(block.language)) {
		return { record: { classification: 'config', channel: 'manual-config' } };
	}
	if (OUTPUT_LANGUAGES.has(block.language)) {
		return { record: { classification: 'output', channel: 'reviewed-output' } };
	}
	const compiler = COMPILER_CHANNEL.get(block.language);
	if (!compiler) {
		return { errors: [where + ': no compiler channel for language ' + block.language + '; use a supported language or fence it as output'] };
	}
	const problem = syntaxProblem(block);
	if (marker?.directive === 'fragment') {
		if (problem === null) {
			return { errors: [where + ': fragment marker on a block that parses standalone; remove the marker'] };
		}
		return {
			record: {
				classification: 'fragment',
				channel: 'reviewed-fragment',
				reason: marker.attributes.reason.slice(0, 240)
			}
		};
	}
	if (problem !== null) {
		return {
			errors: [
				where + ': ' + compiler + ' failed: ' + problem +
				' (a deliberate excerpt needs <!-- doc-code: fragment reason="..." --> on the line above the fence)'
			]
		};
	}
	if (block.language === 'json' || block.language === 'yaml') {
		return { record: { classification: 'syntax', channel: compiler } };
	}
	if (marker?.directive === 'no-run') {
		const reason = marker.attributes.reason;
		if (!NO_RUN_VOCABULARY.some((token) => reason === token || reason.startsWith(token + ':') || reason.startsWith(token + ' '))) {
			return { errors: [where + ': no-run reason must start with one of: ' + NO_RUN_VOCABULARY.join(', ')] };
		}
		return { record: { classification: 'syntax', channel: compiler, reason: 'not runnable: ' + reason } };
	}
	if (block.language === 'svelte') {
		const scriptBlock = { language: 'ts', content: scriptSource(block) };
		const analysis = scriptBlock.content.trim() ? analyzeModule(scriptBlock) : { imports: [] };
		const { appContext } = splitSpecifiers(analysis.imports || [], pkg.name);
		if (appContext.length) {
			return {
				record: {
					classification: 'tutorial',
					channel: 'app-context',
					reason: 'app-context imports: ' + appContext.join(', ')
				}
			};
		}
		return { record: { classification: 'syntax', channel: compiler, reason: 'not runnable: browser-component' } };
	}
	const analysis = analyzeModule(block);
	const { appContext } = splitSpecifiers(analysis.imports, pkg.name);
	if (appContext.length || analysis.dynamicImport) {
		const detail = appContext.length ? appContext.join(', ') : 'dynamic import';
		return {
			record: {
				classification: 'tutorial',
				channel: 'app-context',
				reason: 'app-context imports: ' + detail
			}
		};
	}
	if (marker?.directive === 'ambient') {
		return {
			record: {
				classification: 'syntax',
				channel: compiler,
				reason: 'not runnable: ambient-identifiers ' + marker.attributes.names
			}
		};
	}
	if (analysis.free.length) {
		return {
			record: {
				classification: 'syntax',
				channel: compiler,
				reason: 'not runnable: ambient-identifiers ' + analysis.free.join(', ')
			}
		};
	}
	if (!analysis.hasRuntimeCode) {
		return {
			record: {
				classification: 'syntax',
				channel: compiler,
				reason: 'not runnable: no-runtime-code'
			}
		};
	}
	return {
		record: {
			classification: 'executed',
			channel: 'packed-runtime',
			verification: PACKED_VERIFICATION
		}
	};
}

function ambientNamesOf(block) {
	if (block.marker?.directive !== 'ambient') return [];
	return block.marker.attributes.names.split(',').map((name) => name.trim()).filter(Boolean);
}

function summarize(records) {
	const classifications = {};
	const channels = {};
	const notRunnable = {};
	for (const record of records) {
		classifications[record.classification] = (classifications[record.classification] || 0) + 1;
		channels[record.channel] = (channels[record.channel] || 0) + 1;
		if (record.classification === 'tutorial') {
			notRunnable['app-context'] = (notRunnable['app-context'] || 0) + 1;
		} else if (typeof record.reason === 'string' && record.reason.startsWith('not runnable: ')) {
			const token = record.reason.slice('not runnable: '.length).split(/[\s:]/, 1)[0];
			notRunnable[token] = (notRunnable[token] || 0) + 1;
		}
	}
	return { classifications, channels, notRunnable };
}

export function classifyExamples(sources, rootDirectory = root) {
	const blocks = [];
	const errors = [];
	for (const document of documents) {
		const source = sources[document];
		if (typeof source !== 'string') {
			errors.push('missing documentation source: ' + document);
			continue;
		}
		for (const block of inventoryMarkdown(source, document)) {
			const { record, errors: problems } = classifyBlock(block, rootDirectory);
			if (problems) {
				errors.push(...problems);
				continue;
			}
			if (block.mustRun && record.classification !== 'executed') {
				errors.push(`${block.document}:${block.line}: run fence must be executable (${record.reason || record.channel})`);
			}
			blocks.push({ ...block, ...record });
		}
	}
	return { blocks, errors };
}

export function checkExamples(sources, rootDirectory = root) {
	const { blocks, errors } = classifyExamples(sources, rootDirectory);
	const context = {};
	for (const block of blocks) {
		if (!['syntax', 'executed', 'tutorial'].includes(block.classification)) continue;
		const where = block.document + ':' + block.line;
		if (block.verification && !existsSync(join(rootDirectory, block.verification))) {
			errors.push(where + ': verification target does not exist: ' + block.verification);
		}
		for (const problem of packageImportProblems(block, rootDirectory)) {
			errors.push(where + ': ' + problem);
		}
		for (const problem of memberSurfaceProblems(block, rootDirectory)) {
			errors.push(where + ': ' + problem);
		}
		if (block.language === 'ts') {
			const problem = typeCheckProblem(block, {
				ambientNames: ambientNamesOf(block),
				tutorial: block.classification === 'tutorial'
			}, rootDirectory, context);
			if (problem !== null) errors.push(where + ': typescript failed: ' + problem);
		}
	}
	return { blocks, errors };
}

export function loadSources(rootDirectory = root) {
	return Object.fromEntries(documents.map((document) => [
		document,
		readFileSync(join(rootDirectory, document), 'utf8')
	]));
}

/** The js, ts and svelte examples in the comments of the shipped declarations. */
export function typeCommentBlocks(rootDirectory = root) {
	return readdirSync(join(rootDirectory, 'src'), { recursive: true })
		.map((name) => 'src/' + String(name).replaceAll('\\', '/'))
		.filter((name) => name.endsWith('.d.ts'))
		.sort()
		.flatMap((name) => typeCommentExamples(readFileSync(join(rootDirectory, name), 'utf8'), name));
}

/**
 * @param {string} declarations
 * @param {string} document
 */
export function typeCommentExamples(declarations, document) {
	const source = normalized(declarations);
	return [...source.matchAll(/\/\*\*[\s\S]*?\*\//g)].flatMap((comment) => {
		const line = source.slice(0, comment.index).split('\n').length;
		return inventoryMarkdown(comment[0].replace(/^[ \t]*\*(?!\/) ?/gm, ''), document)
			.filter((block) => ['js', 'ts', 'svelte'].includes(block.language))
			.map((block) => ({ ...block, line: line + block.line - 1 }));
	});
}

/** Check the imports and names of examples from type comments. */
export function typeCommentProblems(blocks, rootDirectory = root) {
	return blocks.flatMap((block) => [
		...packageImportProblems(block, rootDirectory),
		...memberSurfaceProblems(block, rootDirectory),
		.../['"]svelte-realtime(?:\/[^'"]*)?['"]/.test(scriptSource(block)) ? ['imports svelte-realtime, whose names this package cannot check'] : []
	].map((problem) => block.document + ':' + block.line + ': ' + problem));
}

function main() {
	const { blocks, errors } = checkExamples(loadSources());
	const comments = typeCommentBlocks();
	errors.push(...typeCommentProblems(comments));
	if (errors.length) {
		console.error('check-doc-code FAILED:');
		for (const error of errors) console.error('  x ' + error);
		process.exitCode = 1;
		return;
	}
	const { classifications, channels, notRunnable } = summarize(blocks);
	console.log(
		'check-doc-code: ' + blocks.length + ' documentation fences classified; classes ' +
		Object.entries(classifications).map(([name, count]) => name + '=' + count).join(', ') +
		'; channels ' + Object.entries(channels).map(([name, count]) => name + '=' + count).join(', ') +
		'; not runnable ' + Object.entries(notRunnable).map(([name, count]) => name + '=' + count).join(', ') +
		'; type comment examples=' + comments.length
	);
}

if (isScriptEntry(import.meta.url)) main();
