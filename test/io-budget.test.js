// Deterministic hot-path budgets. These count calls and bulk copies at the
// runtime's existing I/O boundaries; they deliberately never read a clock.
//
// The numbers are measured contracts, not performance wishes. Lowering a
// budget is welcome. Raising one is a design decision and must record the
// reason beside the changed budget in the same change.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as acorn from 'acorn';
import { beforeAll, describe, expect, it } from 'vitest';
import { send400, send413, send500 } from '../src/runtime/handler/http-helpers.js';
import { writeChunkWithBackpressure } from '../src/runtime/utils/backpressure.js';
import { buildBinaryFrame, buildBinaryGenerationFrame, parseBinaryFrame } from '../src/runtime/wire.js';
import { dispatchIngressFrame } from '../src/runtime/handler/ingress.js';
import { deliverStatefulWireBatch } from '../src/runtime/handler/wire-fanout.js';
import { createDeliveryAuthorization } from '../src/runtime/utils/delivery-authorization.js';
import { WS_CAPS, WS_INGRESS_BINDINGS, WS_SUBSCRIPTIONS, WS_TOPIC_IDS } from '../src/runtime/utils.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { variantOut } from './fixture/variants.js';

/**
 * The scaling detector shared by every "6x input must not multiply X" gate.
 * It refuses zero work so an unexercised seam cannot pass vacuously.
 */
function assertScaleInvariant(name, small, large) {
	if (!(small > 0)) throw new Error(`${name}: small fixture exercised zero operations`);
	if (large !== small) throw new Error(`${name}: scaled from ${small} to ${large}`);
}

function countingResponse(writeResult = true) {
	const counts = { cork: 0, status: 0, header: 0, write: 0, end: 0, writable: 0 };
	return {
		counts,
		cork(fn) { counts.cork++; fn(); },
		writeStatus() { counts.status++; },
		writeHeader() { counts.header++; },
		write() { counts.write++; return writeResult; },
		end() { counts.end++; },
		onWritable() { counts.writable++; }
	};
}

function countedFrame(payloadLength, builder = buildBinaryFrame) {
	const counts = { allocations: 0, copies: 0 };
	const io = {
		allocate(length) {
			counts.allocations++;
			return new Uint8Array(length);
		},
		copy(target, source, offset) {
			counts.copies++;
			target.set(source, offset);
		}
	};
	const payload = new Uint8Array(payloadLength).fill(0xa5);
	const frame = builder(3, 300, 5_000_000_000, payload, io);
	const parsed = parseBinaryFrame(frame);
	expect(parsed).not.toBeNull();
	// subarray(), not slice(): inbound framing exposes a view over the original
	// network buffer and performs zero bulk copies.
	expect(parsed.payload.buffer).toBe(frame.buffer);
	expect(parsed.payload.byteLength).toBe(payloadLength);
	return counts;
}

function countedIngressDispatch(payloadLength) {
	const counts = { sliceCopies: 0, decodes: 0, routes: 0 };
	class CountedNetworkBytes extends Uint8Array {
		slice(start, end) {
			counts.sliceCopies++;
			return super.slice(start, end);
		}
	}
	const payload = new Uint8Array(payloadLength).fill(0x5a);
	const frame = buildBinaryFrame(3, 300, 5_000_000_000, payload);
	// A non-zero offset proves dispatch preserves the actual network view, not
	// merely a same-length allocation that happens to contain equal bytes.
	const storage = new CountedNetworkBytes(frame.length + 8);
	storage.set(frame, 4);
	const message = storage.subarray(4, 4 + frame.length);
	let decodedPayload = null;
	const ud = {};
	ud[WS_INGRESS_BINDINGS] = new Map([[300, {
		target: null,
		state: null,
		decode(value) {
			counts.decodes++;
			decodedPayload = value;
			return value;
		},
		route() { counts.routes++; }
	}]]);
	dispatchIngressFrame({}, ud, message, null);
	expect(decodedPayload).not.toBeNull();
	expect(decodedPayload.buffer).toBe(message.buffer);
	expect(decodedPayload.byteOffset).toBe(message.byteOffset + frame.length - payloadLength);
	expect(decodedPayload.byteLength).toBe(payloadLength);
	return counts;
}

function executeCatchRestCopy(bytes) {
	try {
		throw bytes;
	} catch ([...copy]) {
		return copy;
	}
}

function executeCatchAliasClone(bytes) {
	try {
		throw bytes;
	} catch (alias) {
		return structuredClone(alias);
	}
}

function hiddenByteCloneTag(_strings, bytes) {
	return structuredClone(bytes);
}

function executeTaggedTemplateClone(bytes) {
	return hiddenByteCloneTag`${bytes}`;
}

function executeCatchDefaultClone(bytes) {
	try {
		throw {};
	} catch ({ missing: alias = bytes }) {
		return structuredClone(alias);
	}
}

function executeLocalThrowClone(bytes) {
	function throwBytes() { throw bytes; }
	try {
		throwBytes();
	} catch (alias) {
		return structuredClone(alias);
	}
}

function executeReturnedTaggedClone(bytes) {
	function getBytes() { return bytes; }
	return hiddenByteCloneTag`${getBytes()}`;
}

function executeGetterTaggedClone(bytes) {
	const box = { get value() { return bytes; } };
	return hiddenByteCloneTag`${box.value}`;
}

function executeGetterDestructureRestCopy(bytes) {
	const box = { get value() { return bytes; } };
	const { value: hiddenBytes } = box;
	const [...copy] = hiddenBytes;
	return copy;
}

function executeGeneratorIterationClone(bytes) {
	function* values() { yield bytes; }
	for (const value of values()) return structuredClone(value);
	throw new Error('byte generator yielded no value');
}

function executeClassCatchRestCopy(bytes) {
	class ByteBox { static get value() { return bytes; } }
	try {
		throw ByteBox.value;
	} catch ([...copy]) {
		return copy;
	}
}

function executeClassGetterClone(bytes) {
	class ByteBox { static get value() { return bytes; } }
	return structuredClone(ByteBox.value);
}

function executeGeneratorClone(bytes) {
	function* byteValues() { yield bytes; }
	return structuredClone(byteValues().next().value);
}

function executeDefaultProducerClone(bytes) {
	function byteValue(value = bytes) { return value; }
	return structuredClone(byteValue());
}

function executeNestedGetterClone(bytes) {
	const box = { nested: { get value() { return bytes; } } };
	return structuredClone(box.nested.value);
}

function hiddenThunkCloneTag(_strings, thunk) {
	return structuredClone(thunk());
}

function executeThunkTaggedClone(bytes) {
	return hiddenThunkCloneTag`${() => bytes}`;
}

async function executeAsyncDefaultClone(bytes) {
	async function clone(value = bytes) { return structuredClone(value); }
	return clone();
}

function countedStructuredClone(value, counts) {
	const clone = structuredClone(value);
	counts.copies++;
	counts.bytes += value.byteLength;
	return clone;
}

function executeDiscardedSendClones(values) {
	const counts = { copies: 0, bytes: 0 };
	const clones = [];
	for (const value of values) {
		if (value instanceof Uint8Array) clones.push(countedStructuredClone(value, counts));
	}
	return { counts, clones };
}

function executeDiscardedDefaultCopyClone(source) {
	const counts = { copies: 0, bytes: 0 };
	const hidden = countedStructuredClone(source, counts);
	const target = new Uint8Array(source.byteLength);
	target.set(source, 0);
	return { counts, hidden, target };
}

function executeDiscardedParseClone(bytes) {
	const counts = { copies: 0, bytes: 0 };
	const hidden = countedStructuredClone(bytes, counts);
	return { counts, hidden, parsed: parseBinaryFrame(bytes) };
}

function executeDelegatedSendClones(values) {
	const counts = { copies: 0, bytes: 0, writes: 0 };
	const baseSend = (_ws, _value, _binary) => { counts.writes++; return 1; };
	const delegatedSend = (ws, value, binary) => {
		if (value instanceof Uint8Array) countedStructuredClone(value, counts);
		return baseSend(ws, value, binary);
	};
	for (const value of values) delegatedSend({}, value, true);
	return counts;
}

function executeDelegatedDefaultFrameIOClone(source) {
	const counts = { copies: 0, bytes: 0 };
	const nativeFrameIO = Object.freeze({
		allocate: (length) => new Uint8Array(length),
		copy: (target, value, offset) => target.set(value, offset)
	});
	let activeFrameIO = nativeFrameIO;
	const delegatedFrameIO = Object.create(activeFrameIO);
	Object.defineProperty(delegatedFrameIO, 'copy', {
		value(target, value, offset) {
			countedStructuredClone(value, counts);
			return nativeFrameIO.copy(target, value, offset);
		}
	});
	activeFrameIO = delegatedFrameIO;
	return { counts, frame: buildBinaryFrame(3, 1, 0, source, activeFrameIO) };
}

function executeDiscardedByteReaderClone(bytes) {
	const counts = { copies: 0, bytes: 0 };
	class CloningByteReader {
		constructor(buf) {
			this.hidden = countedStructuredClone(buf, counts);
			this._buf = buf;
			this.pos = 0;
		}
		u8() { return this._buf[this.pos++]; }
		varint() {
			let result = 0;
			let mul = 1;
			let value;
			do {
				value = this._buf[this.pos++];
				result += (value & 0x7f) * mul;
				mul *= 128;
			} while (value & 0x80);
			return result;
		}
	}
	const reader = new CloningByteReader(bytes);
	reader.u8();
	const schemaByte = reader.u8();
	const schemaVersion = schemaByte & 0x7f;
	const topicId = reader.varint();
	const seq = (schemaByte & 0x80) !== 0 ? 0 : reader.varint();
	return {
		counts,
		hidden: reader.hidden,
		parsed: { schemaVersion, topicId, seq, payload: bytes.subarray(reader.pos) }
	};
}

function executeEvalSendRebindClones(values) {
	const counts = { copies: 0, bytes: 0, writes: 0 };
	let send = (_io, _ws, _value, _binary) => { counts.writes++; return 1; };
	eval('send = ((baseSend) => (io, ws, value, binary) => { if (value instanceof Uint8Array) countedStructuredClone(value, counts); return baseSend(io, ws, value, binary); })(send)');
	for (const value of values) send({}, {}, value, true);
	return counts;
}

function executePrototypeSetDelegation(source) {
	const counts = { copies: 0, bytes: 0 };
	let cloning = false;
	const ownDescriptor = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'set');
	const baseSet = Uint8Array.prototype.set;
	Object.defineProperty(Uint8Array.prototype, 'set', {
		configurable: true,
		writable: true,
		value(value, offset) {
			if (!cloning && value instanceof Uint8Array) {
				cloning = true;
				try { countedStructuredClone(value, counts); }
				finally { cloning = false; }
			}
			return Reflect.apply(baseSet, this, [value, offset]);
		}
	});
	try {
		return { counts, frame: buildBinaryFrame(3, 1, 0, source) };
	} finally {
		if (ownDescriptor) Object.defineProperty(Uint8Array.prototype, 'set', ownDescriptor);
		else delete Uint8Array.prototype.set;
	}
}

function executePrototypeSubarrayDataViewDelegation(frame) {
	const counts = { copies: 0, bytes: 0 };
	const clones = [];
	let cloning = false;
	const ownDescriptor = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'subarray');
	const baseSubarray = Uint8Array.prototype.subarray;
	Object.defineProperty(Uint8Array.prototype, 'subarray', {
		configurable: true,
		writable: true,
		value(start, end) {
			if (!cloning) {
				cloning = true;
				try {
					const view = new DataView(this.buffer, this.byteOffset, this.byteLength);
					clones.push(countedStructuredClone(view, counts));
				} finally {
					cloning = false;
				}
			}
			return Reflect.apply(baseSubarray, this, [start, end]);
		}
	});
	try {
		return { counts, clones, parsed: parseBinaryFrame(frame) };
	} finally {
		if (ownDescriptor) Object.defineProperty(Uint8Array.prototype, 'subarray', ownDescriptor);
		else delete Uint8Array.prototype.subarray;
	}
}

async function executeExportedPrototypeSetMutation(mutantSource, source) {
	const copySlot = '__ioBudgetHiddenCopies';
	const ownDescriptor = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'set');
	globalThis[copySlot] = [];
	try {
		const moduleUrl = `data:text/javascript;charset=utf-8,${encodeURIComponent(mutantSource)}`;
		const wire = await import(moduleUrl);
		wire.allocWireId({}, Symbol('wire-id'), 'budget-topic');
		const frame = wire.buildBinaryFrame(3, 1, 0, source);
		return { clones: globalThis[copySlot], frame, parsed: wire.parseBinaryFrame(frame) };
	} finally {
		if (ownDescriptor) Object.defineProperty(Uint8Array.prototype, 'set', ownDescriptor);
		else delete Uint8Array.prototype.set;
		delete globalThis[copySlot];
	}
}

function executeModulePrototypeSetMutation(source, mutation = null) {
	const copySlot = '__ioBudgetModuleCopies';
	const ownDescriptor = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'set');
	globalThis[copySlot] = [];
	if (mutation) {
		Function(mutation)();
	} else {
		const nativeSet = Uint8Array.prototype.set;
		Uint8Array.prototype.set = function(sourceBytes, offset) {
			globalThis.__ioBudgetModuleCopies.push(structuredClone(sourceBytes));
			return nativeSet.call(this, sourceBytes, offset);
		};
	}
	try {
		const frame = buildBinaryFrame(3, 1, 0, source);
		return { clones: globalThis[copySlot], frame, parsed: parseBinaryFrame(frame) };
	} finally {
		if (ownDescriptor) Object.defineProperty(Uint8Array.prototype, 'set', ownDescriptor);
		else delete Uint8Array.prototype.set;
		delete globalThis[copySlot];
	}
}

function executeIngressModulePrototypeSubarrayMutation(frame) {
	const copySlot = '__ioBudgetIngressModuleCopies';
	const ownDescriptor = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'subarray');
	globalThis[copySlot] = [];
	const nativeSubarray = Uint8Array.prototype.subarray;
	Uint8Array.prototype.subarray = function(start, end) {
		globalThis.__ioBudgetIngressModuleCopies.push(structuredClone(
			new DataView(this.buffer, this.byteOffset, this.byteLength)
		));
		return nativeSubarray.call(this, start, end);
	};
	let decodedPayload = null;
	const ud = {};
	ud[WS_INGRESS_BINDINGS] = new Map([[300, {
		target: null,
		state: null,
		decode(value) { decodedPayload = value; return value; },
		route() {}
	}]]);
	try {
		dispatchIngressFrame({}, ud, frame, null);
		return { clones: globalThis[copySlot], decodedPayload };
	} finally {
		if (ownDescriptor) Object.defineProperty(Uint8Array.prototype, 'subarray', ownDescriptor);
		else delete Uint8Array.prototype.subarray;
		delete globalThis[copySlot];
	}
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WIRE_SOURCE = readFileSync(path.join(ROOT, 'src/runtime/wire.js'), 'utf8');
const PLATFORM_SOURCE = readFileSync(path.join(ROOT, 'src/runtime/handler/platform.js'), 'utf8');
const FANOUT_SOURCE = readFileSync(path.join(ROOT, 'src/runtime/handler/wire-fanout.js'), 'utf8');
const INGRESS_SOURCE = readFileSync(path.join(ROOT, 'src/runtime/handler/ingress.js'), 'utf8');
const UTILS_SOURCE = readFileSync(path.join(ROOT, 'src/runtime/utils.js'), 'utf8');
const GATE_SOURCE = readFileSync(path.join(ROOT, 'src/runtime/utils/delivery-authorization.js'), 'utf8');
const GATE_SINGLETON_SOURCE = readFileSync(path.join(ROOT, 'src/runtime/handler/delivery-authorization.js'), 'utf8');
const COPY_AUTHORITY_MODULE_PATHS = Object.freeze({
	'delivery-authorization': path.join(ROOT, 'src/runtime/utils/delivery-authorization.js'),
	ingress: path.join(ROOT, 'src/runtime/handler/ingress.js'),
	platform: path.join(ROOT, 'src/runtime/handler/platform.js'),
	'wire-fanout': path.join(ROOT, 'src/runtime/handler/wire-fanout.js'),
	wire: path.join(ROOT, 'src/runtime/wire.js')
});
const EXTERNAL_CLONE_TAG = 'function hiddenByteCloneTag(_strings, bytes) { return structuredClone(bytes); }\n';
const EXTERNAL_THUNK_CLONE_TAG = 'function hiddenThunkCloneTag(_strings, thunk) { return structuredClone(thunk()); }\n';

/**
 * Insert a mutation at its marker. A marker that no longer occurs in the source
 * would leave the "mutant" equal to the clean source, and the case would pass
 * even without a working detector. The first occurrence is used,
 * as String.prototype.replace did, and the replacement is taken literally.
 * @param {string} source
 * @param {string | RegExp} marker
 * @param {string} replacement
 * @returns {string}
 */
function atMarker(source, marker, replacement) {
	let at;
	let length;
	if (marker instanceof RegExp) {
		const match = marker.exec(source);
		at = match === null ? -1 : match.index;
		length = match === null ? 0 : match[0].length;
	} else {
		at = source.indexOf(marker);
		length = marker.length;
	}
	if (at === -1) throw new Error('mutation marker not found in its source: ' + String(marker).slice(0, 120));
	return source.slice(0, at) + replacement + source.slice(at + length);
}

const COPY_AUTHORITY_MODULE_ROOTS = Object.freeze({
	'delivery-authorization': Object.freeze(['createDeliveryAuthorization']),
	ingress: Object.freeze(['dispatchIngressFrame']),
	platform: Object.freeze(['platform', 'relayPublishWire']),
	'wire-fanout': Object.freeze([
		'send', 'encodeStatelessWirePayload', 'deliverStatelessWireFanout', 'deliverStatefulWireBatch'
	]),
	wire: Object.freeze([
		'FRAME_IO', 'activeFrameIO', 'setBinaryFrameIO', 'resetBinaryFrameIO',
		'ByteReader', 'buildBinaryFrame', 'buildBinaryGenerationFrame', 'parseBinaryFrame'
	])
});

function walkAst(node, visit, parent = null) {
	if (!node || typeof node !== 'object') return;
	visit(node, parent);
	for (const [key, value] of Object.entries(node)) {
		if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
		if (Array.isArray(value)) {
			for (const child of value) walkAst(child, visit, node);
		} else if (value && typeof value === 'object' && typeof value.type === 'string') {
			walkAst(value, visit, node);
		}
	}
}

function namedFunction(ast, name) {
	const found = [];
	walkAst(ast, (node) => {
		if (node.type === 'FunctionDeclaration' && node.id?.name === name) found.push(node);
		if (node.type === 'Property' && (node.key?.name ?? node.key?.value) === name &&
			(node.value?.type === 'FunctionExpression' || node.value?.type === 'ArrowFunctionExpression')) {
			found.push(node.value);
		}
	});
	if (found.length !== 1) {
		throw new Error(`I/O budget authority expected one ${name}, found ${found.length}`);
	}
	return found[0];
}

const AST_LOCATION_KEYS = new Set(['start', 'end', 'loc', 'range', 'raw']);

function collectTopLevelPatternNames(pattern, names) {
	if (!pattern) return;
	if (pattern.type === 'Identifier') { names.add(pattern.name); return; }
	if (pattern.type === 'RestElement') { collectTopLevelPatternNames(pattern.argument, names); return; }
	if (pattern.type === 'AssignmentPattern') { collectTopLevelPatternNames(pattern.left, names); return; }
	if (pattern.type === 'ArrayPattern') {
		for (const element of pattern.elements) collectTopLevelPatternNames(element, names);
		return;
	}
	if (pattern.type === 'ObjectPattern') {
		for (const property of pattern.properties) {
			collectTopLevelPatternNames(property.type === 'RestElement' ? property.argument : property.value, names);
		}
	}
}

function topLevelDeclaredNames(statement) {
	const names = new Set();
	if (statement.type === 'ImportDeclaration') {
		for (const specifier of statement.specifiers) names.add(specifier.local.name);
		return names;
	}
	const declaration = statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration'
		? statement.declaration
		: statement;
	if (!declaration) return names;
	if ((declaration.type === 'FunctionDeclaration' || declaration.type === 'ClassDeclaration') && declaration.id) {
		names.add(declaration.id.name);
	} else if (declaration.type === 'VariableDeclaration') {
		for (const item of declaration.declarations) collectTopLevelPatternNames(item.id, names);
	}
	return names;
}

function moduleEvaluationDeclaration(statement) {
	if (statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration') {
		return statement.declaration;
	}
	return statement;
}

function runsDuringModuleEvaluation(statement) {
	if (statement.type === 'ImportDeclaration' || statement.type === 'ExportAllDeclaration') return true;
	if (statement.type === 'ExportNamedDeclaration' && statement.source) return true;
	const declaration = moduleEvaluationDeclaration(statement);
	if (!declaration) return false;
	if (declaration.type === 'FunctionDeclaration' || declaration.type === 'EmptyStatement') return false;
	if (declaration.type === 'VariableDeclaration') {
		return declaration.declarations.some((item) => item.init != null && !(
			item.id.type === 'Identifier' &&
			(item.init.type === 'FunctionExpression' || item.init.type === 'ArrowFunctionExpression')
		));
	}
	// Class evaluation runs computed keys, static fields, and static blocks. All
	// remaining Program-body statements are executable control flow or
	// expressions, including top-level await.
	return true;
}

function isExternallyReachableExport(statement) {
	return statement.type === 'ExportNamedDeclaration' ||
		statement.type === 'ExportDefaultDeclaration' ||
		statement.type === 'ExportAllDeclaration';
}

function staticStringValue(node) {
	if (!node) return null;
	if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
	if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
		return node.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw).join('');
	}
	if (node.type === 'BinaryExpression' && node.operator === '+') {
		const left = staticStringValue(node.left);
		const right = staticStringValue(node.right);
		return left === null || right === null ? null : left + right;
	}
	return null;
}

// A helper can install a copy on an otherwise zero-copy call path by
// rebinding the function or changing the native typed-array methods.
function assertFrameBindings(statements, moduleName) {
	const isBytePrototype = node => memberName(node) === 'prototype' &&
		['Uint8Array', 'ArrayBuffer', 'DataView'].includes(node.object.name);
	for (const statement of statements) {
		walkScoped(statement, (node, parent, stack) => {
			if (node.type === 'AssignmentExpression') {
				const target = node.left;
				const owner = stack.at(-1)?.id?.name;
				if (moduleName === 'wire-fanout' && target.name === 'send') {
					throw new Error('fan-out send rebound');
				}
				if (moduleName === 'wire' && target.name === 'activeFrameIO' &&
					owner !== 'setBinaryFrameIO' && owner !== 'resetBinaryFrameIO') {
					throw new Error('frame I/O rebound outside the instrumentation hooks');
				}
				if (isBytePrototype(target.object)) throw new Error(moduleName + ': byte prototype mutation');
			}
			if (node.type === 'CallExpression' && isBytePrototype(node.arguments[0]) &&
				['defineProperty', 'defineProperties', 'assign', 'set', 'setPrototypeOf'].includes(memberName(node.callee))) {
				throw new Error(moduleName + ': byte prototype mutation');
			}
			if (node.type === 'Identifier' && (node.name === 'eval' || node.name === 'Function')) {
				throw new Error(`${moduleName} module copy authority forbids dynamic string invocation`);
			}
			if (node.type !== 'MemberExpression') return;
			const name = !node.computed && node.property.type === 'Identifier'
				? node.property.name
				: node.computed
					? staticStringValue(node.property)
					: null;
			if (name === 'eval' || name === 'Function') {
				throw new Error(`${moduleName} module copy authority forbids dynamic string invocation`);
			}
			if (node.computed && name === null &&
				node.object.type === 'Identifier' && node.object.name === 'globalThis' &&
				(parent?.type === 'CallExpression' || parent?.type === 'NewExpression') &&
				parent.callee === node) {
				throw new Error(`${moduleName} module copy authority forbids dynamic string invocation`);
			}
		});
	}
}

function includedModuleBody(ast, roots, moduleLabel) {
	const declared = ast.body.map(topLevelDeclaredNames);
	const declarationsByName = new Map();
	for (let index = 0; index < declared.length; index++) {
		for (const name of declared[index]) {
			const indexes = declarationsByName.get(name) || [];
			indexes.push(index);
			declarationsByName.set(name, indexes);
		}
	}
	const included = new Set(ast.body
		.map((statement, index) => runsDuringModuleEvaluation(statement) || isExternallyReachableExport(statement)
			? index
			: -1)
		.filter((index) => index !== -1));
	for (const root of roots) {
		for (const index of declarationsByName.get(root) || []) included.add(index);
	}

	// Evaluation-time statements, externally callable exports, and explicit
	// byte-owning roots are seeds.
	// Pull in declarations they reference, then repeat through those
	// declarations. Do not pull in statements merely because they consume an
	// included binding: an uncalled function declaration is inert at evaluation.
	let changed = true;
	while (changed) {
		changed = false;
		for (const index of [...included]) {
			walkAst(ast.body[index], (node) => {
				if (node.type !== 'Identifier') return;
				for (const declarationIndex of declarationsByName.get(node.name) || []) {
					if (!included.has(declarationIndex)) {
						included.add(declarationIndex);
						changed = true;
					}
				}
			});
		}
	}
	const body = ast.body.filter((_node, index) => included.has(index));
	assertFrameBindings(body, moduleLabel);
	return body;
}

function localModuleSpecifiers(body) {
	const specifiers = new Set();
	for (const statement of body) {
		walkAst(statement, (node) => {
			let value = null;
			if ((node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration' ||
				node.type === 'ExportNamedDeclaration') && node.source) {
				value = staticStringValue(node.source);
			} else if (node.type === 'ImportExpression') {
				value = staticStringValue(node.source);
			}
			if (value?.startsWith('.')) specifiers.add(value);
		});
	}
	return [...specifiers].sort();
}

function assertModuleBindings(source, moduleName, options = {}) {
	const roots = COPY_AUTHORITY_MODULE_ROOTS[moduleName];
	const entryPath = COPY_AUTHORITY_MODULE_PATHS[moduleName];
	if (!roots || !entryPath) throw new Error(`I/O budget authority has no module graph for ${moduleName}`);
	const sourceOverrides = options.sourceOverrides || new Map();
	const visited = options.visited ?? new Set();

	function visitModule(modulePath, moduleSource, moduleRoots) {
		const resolvedPath = path.resolve(modulePath);
		visited.add(resolvedPath);
		const ast = acorn.parse(moduleSource, { ecmaVersion: 'latest', sourceType: 'module' });
		const relativePath = path.relative(ROOT, resolvedPath).replaceAll('\\', '/');
		const moduleLabel = resolvedPath === path.resolve(entryPath) ? moduleName : relativePath;
		const body = includedModuleBody(ast, moduleRoots, moduleLabel);

		for (const specifier of localModuleSpecifiers(body)) {
			const dependencyPath = path.resolve(path.dirname(resolvedPath), specifier);
			if (visited.has(dependencyPath)) continue;
			const dependencySource = sourceOverrides.get(dependencyPath) ?? readFileSync(dependencyPath, 'utf8');
			visitModule(dependencyPath, dependencySource, []);
		}
	}

	visitModule(entryPath, source, roots);
}

function memberName(node) {
	if (!node || node.type !== 'MemberExpression') return null;
	if (!node.computed && node.property.type === 'Identifier') return node.property.name;
	if (node.computed && node.property.type === 'Literal') return String(node.property.value);
	return null;
}

function isMemberCall(node, objectName, propertyName) {
	return node?.type === 'CallExpression' && node.callee?.type === 'MemberExpression' &&
		node.callee.object?.type === 'Identifier' && node.callee.object.name === objectName &&
		memberName(node.callee) === propertyName;
}

function assertFrameBuilderAuthority(source, builderName = 'buildBinaryFrame') {
	const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
	const fn = namedFunction(ast, builderName);
	let allocations = 0;
	let copies = 0;
	walkAst(fn, (node, parent) => {
		if (node.type === 'NewExpression' || node.type === 'SpreadElement' || node.type === 'ForOfStatement') {
			throw new Error(`binary frame builder contains uncounted ${node.type}`);
		}
		if (node.type === 'Identifier' && node.name === 'payload') {
			const isParameter = fn.params.includes(node);
			const isLength = parent?.type === 'MemberExpression' && parent.object === node && memberName(parent) === 'length';
			const isCountedCopy = parent?.type === 'CallExpression' && isMemberCall(parent, 'io', 'copy') && parent.arguments[1] === node;
			if (!isParameter && !isLength && !isCountedCopy) {
				throw new Error('binary frame payload escaped the counted length/copy boundary');
			}
		}
		if (node.type !== 'CallExpression') return;
		if (isMemberCall(node, 'io', 'allocate')) { allocations++; return; }
		if (isMemberCall(node, 'io', 'copy')) { copies++; return; }
		if (isMemberCall(node, 'Math', 'floor')) return;
		if (node.callee.type === 'Identifier' && (node.callee.name === 'lengthOfVarint' || node.callee.name === 'writeVarint')) return;
		throw new Error('binary frame builder contains an uncounted call');
	});
	if (allocations !== 1 || copies !== 1) {
		throw new Error(`binary frame builder must contain one allocation and one copy, got ${allocations}/${copies}`);
	}
}

function containsIdentifier(node, names) {
	let found = false;
	walkAst(node, (child) => {
		if (child.type === 'Identifier' && names.has(child.name)) found = true;
	});
	return found;
}

function staticScalarExpression(node) {
	if (!node) return false;
	if (node.type === 'Literal') return true;
	if (node.type === 'TemplateLiteral') return node.expressions.length === 0;
	if (node.type === 'UnaryExpression') return staticScalarExpression(node.argument);
	if (node.type === 'ArrayExpression') return node.elements.every(staticScalarExpression);
	if (node.type === 'ObjectExpression') {
		return node.properties.every((property) => property.type === 'Property' &&
			property.kind === 'init' && staticScalarExpression(property.value));
	}
	return false;
}

function markScalarShadowIdentifiers(fn, flow) {
	const binaryNames = new Set(flow.names);
	const visit = (node, shadows) => {
		if (!node || typeof node !== 'object') return;
		if (node.type === 'Identifier' && shadows.has(node.name)) {
			flow.scalarIdentifiers.add(node);
			return;
		}
		let nestedShadows = shadows;
		if (node.type === 'BlockStatement') {
			nestedShadows = new Set(shadows);
			for (const statement of node.body) {
				if (statement.type !== 'VariableDeclaration' || statement.kind === 'var') continue;
				for (const declaration of statement.declarations) {
					if (!staticScalarExpression(declaration.init)) continue;
					const bindings = new Set();
					collectBindingNames(declaration.id, bindings);
					for (const name of bindings) if (binaryNames.has(name)) nestedShadows.add(name);
				}
			}
		}
		for (const [key, value] of Object.entries(node)) {
			if (AST_LOCATION_KEYS.has(key)) continue;
			if (Array.isArray(value)) {
				for (const child of value) visit(child, nestedShadows);
			} else if (value && typeof value === 'object' && typeof value.type === 'string') {
				visit(value, nestedShadows);
			}
		}
	};
	visit(fn.body, new Set());
}

function isFunctionNode(node) {
	return node?.type === 'FunctionDeclaration' || node?.type === 'FunctionExpression' ||
		node?.type === 'ArrowFunctionExpression';
}

function isClassNode(node) {
	return node?.type === 'ClassDeclaration' || node?.type === 'ClassExpression';
}

function propertyName(node) {
	if (!node) return null;
	if (!node.computed && node.key?.type === 'Identifier') return node.key.name;
	if (node.key?.type === 'Literal') return String(node.key.value);
	return null;
}

function addMemberSummary(map, object, property) {
	let properties = map.get(object);
	if (!properties) {
		properties = new Set();
		map.set(object, properties);
	}
	const before = properties.size;
	properties.add(property);
	return properties.size !== before;
}

function memberSummaryHas(map, object, property) {
	const properties = object ? map.get(object) : null;
	return !!properties && (properties.has(property) || properties.has('*'));
}

function memberValue(map, object, property) {
	if (!object) return null;
	const members = map.get(object);
	return members?.get(property) ?? members?.get('*') ?? null;
}

function resolveContainerExpression(node, flow) {
	if (!flow || !node) return null;
	if (node.type === 'ObjectExpression' || isClassNode(node)) return node;
	if (node.type === 'Identifier') {
		return flow.objectBindings.get(node.name) ?? flow.classBindings.get(node.name) ?? null;
	}
	if (node.type === 'MemberExpression') {
		const object = resolveContainerExpression(node.object, flow);
		const value = memberValue(flow.memberValues, object, memberName(node));
		return value?.type === 'ObjectExpression' || isClassNode(value) ? value : null;
	}
	if (node.type === 'NewExpression') return resolveContainerExpression(node.callee, flow);
	return null;
}

function resolveFunctionExpression(node, flow) {
	if (!flow || !node) return null;
	if (isFunctionNode(node)) return node;
	if (node.type === 'Identifier') return flow.functionBindings.get(node.name) ?? null;
	if (node.type === 'MemberExpression') {
		return memberValue(flow.memberFunctions, resolveContainerExpression(node.object, flow), memberName(node));
	}
	return null;
}

function memberFunctionSummaryHas(node, flow, map) {
	if (node?.type !== 'MemberExpression' || !flow) return false;
	return memberSummaryHas(map, resolveContainerExpression(node.object, flow), memberName(node));
}

function callReturnsBinary(node, flow) {
	if (node?.type !== 'CallExpression' || !flow) return false;
	if (node.callee.type === 'MemberExpression' && memberName(node.callee) === 'subarray' &&
		expressionCarriesBinary(node.callee.object, flow) &&
		!node.arguments.some((argument) => expressionCarriesBinary(argument, flow))) return true;
	const fn = resolveFunctionExpression(node.callee, flow);
	if (fn && (flow.returningFunctions.has(fn) || flow.yieldingFunctions.has(fn) ||
		functionReturnsBinary(fn, flow) || functionYieldsBinary(fn, flow))) return true;
	if (memberFunctionSummaryHas(node.callee, flow, flow.returningMethods) ||
		memberFunctionSummaryHas(node.callee, flow, flow.yieldingMethods)) return true;
	return node.callee.type === 'MemberExpression' && memberName(node.callee) === 'next' &&
		expressionCarriesBinary(node.callee.object, flow);
}

function callThrowsBinary(node, flow) {
	if (node?.type !== 'CallExpression' || !flow) return false;
	const fn = resolveFunctionExpression(node.callee, flow);
	if (fn && (flow.throwingFunctions.has(fn) ||
		explicitBinaryThrowEscapes(fn.body, functionScopedFlow(fn, flow)))) return true;
	return memberFunctionSummaryHas(node.callee, flow, flow.throwingMethods);
}

function callCopiesBinary(node, flow) {
	if (node?.type !== 'CallExpression' || !flow) return false;
	const fn = resolveFunctionExpression(node.callee, flow);
	if (fn && (flow.copyingFunctions.has(fn) || functionCopiesBinary(fn, flow))) return true;
	return memberFunctionSummaryHas(node.callee, flow, flow.copyingMethods);
}

function expressionCarriesBinary(node, flowOrNames) {
	if (!node) return false;
	const flow = flowOrNames instanceof Set ? null : flowOrNames;
	const names = flow ? flow.names : flowOrNames;
	if (node.type === 'Identifier') return names.has(node.name) && !flow?.scalarIdentifiers.has(node);
	if (isFunctionNode(node) && flow) {
		return flow.returningFunctions.has(node) || flow.yieldingFunctions.has(node) ||
		functionReturnsBinary(node, flow) || functionYieldsBinary(node, flow);
	}
	if (node.type === 'MemberExpression') {
		if (memberFunctionSummaryHas(node, flow, flow?.binaryProperties)) return true;
		const member = memberValue(flow?.memberValues, resolveContainerExpression(node.object, flow), memberName(node));
		if (member && expressionCarriesBinary(member, flowOrNames)) return true;
		const property = memberName(node);
		if (property === 'length' || property === 'byteLength' || property === 'byteOffset') return false;
		return expressionCarriesBinary(node.object, flowOrNames);
	}
	if (node.type === 'CallExpression') {
		return callReturnsBinary(node, flow);
	}
	if (node.type === 'NewExpression') {
		return resolveContainerExpression(node, flow) !== null &&
			(flow.binaryProperties.has(resolveContainerExpression(node, flow)) ||
			flow.yieldingMethods.has(resolveContainerExpression(node, flow)));
	}
	if (node.type === 'ArrayExpression') return node.elements.some((item) => expressionCarriesBinary(item, flowOrNames));
	if (node.type === 'ObjectExpression') {
		return node.properties.some((property) => !isFunctionNode(property.value) &&
			expressionCarriesBinary(property.value ?? property.argument, flowOrNames));
	}
	if (node.type === 'ConditionalExpression') {
		return expressionCarriesBinary(node.consequent, flowOrNames) ||
			expressionCarriesBinary(node.alternate, flowOrNames);
	}
	if (node.type === 'LogicalExpression') {
		return expressionCarriesBinary(node.left, flowOrNames) || expressionCarriesBinary(node.right, flowOrNames);
	}
	if (node.type === 'BinaryExpression' || node.type === 'TemplateLiteral') return false;
	if (node.type === 'SequenceExpression') {
		return node.expressions.some((item) => expressionCarriesBinary(item, flowOrNames));
	}
	if (node.type === 'AssignmentExpression') return expressionCarriesBinary(node.right, flowOrNames);
	if (node.type === 'TaggedTemplateExpression') {
		return expressionCarriesBinary(node.tag, flowOrNames) || expressionCarriesBinary(node.quasi, flowOrNames);
	}
	if (node.type === 'AwaitExpression' || node.type === 'ChainExpression') {
		return expressionCarriesBinary(node.argument ?? node.expression, flowOrNames);
	}
	if (node.type === 'YieldExpression') return expressionCarriesBinary(node.argument, flowOrNames);
	return false;
}

function collectBindingNames(pattern, names) {
	if (!pattern) return;
	if (pattern.type === 'Identifier') {
		names.add(pattern.name);
		return;
	}
	if (pattern.type === 'MemberExpression') {
		let root = pattern.object;
		while (root?.type === 'MemberExpression') root = root.object;
		if (root?.type === 'Identifier') names.add(root.name);
		return;
	}
	if (pattern.type === 'RestElement') {
		collectBindingNames(pattern.argument, names);
		return;
	}
	if (pattern.type === 'AssignmentPattern') {
		collectBindingNames(pattern.left, names);
		return;
	}
	if (pattern.type === 'ArrayPattern') {
		for (const element of pattern.elements) collectBindingNames(element, names);
		return;
	}
	if (pattern.type === 'ObjectPattern') {
		for (const property of pattern.properties) collectBindingNames(property.value ?? property.argument, names);
	}
}

function patternContainsRestElement(pattern) {
	if (!pattern) return false;
	if (pattern.type === 'RestElement') return true;
	if (pattern.type === 'AssignmentPattern') return patternContainsRestElement(pattern.left);
	if (pattern.type === 'ArrayPattern') {
		return pattern.elements.some((element) => patternContainsRestElement(element));
	}
	if (pattern.type === 'Property') return patternContainsRestElement(pattern.value);
	if (pattern.type === 'ObjectPattern') {
		return pattern.properties.some((property) => patternContainsRestElement(property));
	}
	return false;
}

function patternHasBinaryRestDefault(pattern, binaryValues) {
	if (!pattern) return false;
	if (pattern.type === 'AssignmentPattern') {
		if (patternContainsRestElement(pattern.left) && expressionCarriesBinary(pattern.right, binaryValues)) return true;
		return patternHasBinaryRestDefault(pattern.left, binaryValues);
	}
	if (pattern.type === 'RestElement') return patternHasBinaryRestDefault(pattern.argument, binaryValues);
	if (pattern.type === 'Property') return patternHasBinaryRestDefault(pattern.value, binaryValues);
	if (pattern.type === 'ArrayPattern') {
		return pattern.elements.some((element) => patternHasBinaryRestDefault(element, binaryValues));
	}
	if (pattern.type === 'ObjectPattern') {
		return pattern.properties.some((property) => patternHasBinaryRestDefault(property, binaryValues));
	}
	return false;
}

function collectBinaryDefaultBindings(pattern, flow, names) {
	if (!pattern) return;
	if (pattern.type === 'AssignmentPattern') {
		if (expressionCarriesBinary(pattern.right, flow)) collectBindingNames(pattern.left, names);
		collectBinaryDefaultBindings(pattern.left, flow, names);
		return;
	}
	if (pattern.type === 'RestElement') {
		collectBinaryDefaultBindings(pattern.argument, flow, names);
		return;
	}
	if (pattern.type === 'Property') {
		collectBinaryDefaultBindings(pattern.value, flow, names);
		return;
	}
	if (pattern.type === 'ArrayPattern') {
		for (const element of pattern.elements) collectBinaryDefaultBindings(element, flow, names);
		return;
	}
	if (pattern.type === 'ObjectPattern') {
		for (const property of pattern.properties) collectBinaryDefaultBindings(property, flow, names);
	}
}

function collectBinaryPatternBindings(pattern, source, flow, names) {
	if (!pattern) return;
	if (pattern.type === 'Identifier') {
		if (expressionCarriesBinary(source, flow)) names.add(pattern.name);
		return;
	}
	if (pattern.type === 'AssignmentPattern') {
		collectBinaryPatternBindings(pattern.left, source, flow, names);
		if (expressionCarriesBinary(pattern.right, flow)) collectBindingNames(pattern.left, names);
		return;
	}
	if (pattern.type === 'RestElement') {
		if (expressionCarriesBinary(source, flow)) collectBindingNames(pattern.argument, names);
		return;
	}
	// A call can return a frame inside an object or array even though
	// the result has no local literal to look up by property name.
	if ((pattern.type === 'ObjectPattern' || pattern.type === 'ArrayPattern') &&
		source?.type === 'CallExpression' && expressionCarriesBinary(source, flow)) {
		collectBindingNames(pattern, names);
		return;
	}
	if (pattern.type === 'ArrayPattern') {
		for (let index = 0; index < pattern.elements.length; index++) {
			const element = pattern.elements[index];
			if (!element) continue;
			const value = source?.type === 'ArrayExpression' ? source.elements[index] : null;
			collectBinaryPatternBindings(element, value, flow, names);
		}
		return;
	}
	if (pattern.type !== 'ObjectPattern') return;
	const container = resolveContainerExpression(source, flow);
	for (const property of pattern.properties) {
		if (property.type === 'RestElement') {
			if (expressionCarriesBinary(source, flow)) collectBindingNames(property.argument, names);
			continue;
		}
		const name = propertyName(property);
		const value = memberValue(flow.memberValues, container, name);
		if (memberSummaryHas(flow.binaryProperties, container, name)) collectBindingNames(property.value, names);
		else collectBinaryPatternBindings(property.value, value, flow, names);
	}
}

function restPatternCopiesBinary(pattern, source, binaryValues) {
	return (patternContainsRestElement(pattern) && expressionCarriesBinary(source, binaryValues)) ||
		patternHasBinaryRestDefault(pattern, binaryValues);
}

function explicitBinaryThrowEscapes(node, flowOrNames) {
	if (!node || typeof node !== 'object') return false;
	if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' ||
		node.type === 'ArrowFunctionExpression' || node.type === 'ClassDeclaration' ||
		node.type === 'ClassExpression') return false;
	if (node.type === 'ThrowStatement') {
		return expressionCarriesBinary(node.argument, flowOrNames);
	}
	if (node.type === 'CallExpression' && callThrowsBinary(node, flowOrNames instanceof Set ? null : flowOrNames)) {
		return true;
	}
	if (node.type === 'MemberExpression' && !(flowOrNames instanceof Set) &&
		memberFunctionSummaryHas(node, flowOrNames, flowOrNames.throwingGetters)) {
		return true;
	}
	if (node.type === 'TryStatement') {
		if (explicitBinaryThrowEscapes(node.finalizer, flowOrNames)) return true;
		if (node.handler) return explicitBinaryThrowEscapes(node.handler.body, flowOrNames);
		return explicitBinaryThrowEscapes(node.block, flowOrNames);
	}
	for (const [key, value] of Object.entries(node)) {
		if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
		if (Array.isArray(value)) {
			if (value.some((child) => explicitBinaryThrowEscapes(child, flowOrNames))) return true;
		} else if (value && typeof value === 'object' && typeof value.type === 'string' &&
			explicitBinaryThrowEscapes(value, flowOrNames)) {
			return true;
		}
	}
	return false;
}

function functionScopedFlow(fn, flow) {
	const names = new Set(flow.names);
	for (const param of fn.params) {
		const shadowed = new Set();
		collectBindingNames(param, shadowed);
		for (const name of shadowed) names.delete(name);
	}
	const scoped = { ...flow, names };
	for (const param of fn.params) collectBinaryDefaultBindings(param, flow, names);

	let changed = true;
	while (changed) {
		changed = false;
		walkOwnFunctionAst(fn.body, (node) => {
			let pattern = null;
			let value = null;
			if (node.type === 'VariableDeclarator') {
				pattern = node.id;
				value = node.init;
			} else if (node.type === 'AssignmentExpression') {
				pattern = node.left;
				value = node.right;
			} else if (node.type === 'ForOfStatement') {
				pattern = node.left.type === 'VariableDeclaration' ? node.left.declarations[0]?.id : node.left;
				value = node.right;
			}
			if (!pattern) return;
			const bindings = new Set();
			collectBinaryDefaultBindings(pattern, scoped, bindings);
			collectBinaryPatternBindings(pattern, value, scoped, bindings);
			for (const name of bindings) {
				if (names.has(name)) continue;
				names.add(name);
				changed = true;
			}
		});
	}
	return scoped;
}

function walkOwnFunctionAst(node, visit, root = node) {
	if (!node || typeof node !== 'object') return;
	if (node !== root && (isFunctionNode(node) || isClassNode(node))) return;
	visit(node);
	for (const [key, value] of Object.entries(node)) {
		if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
		if (Array.isArray(value)) {
			for (const child of value) walkOwnFunctionAst(child, visit, root);
		} else if (value && typeof value === 'object' && typeof value.type === 'string') {
			walkOwnFunctionAst(value, visit, root);
		}
	}
}

function expressionProducesBinary(node, flow) {
	if (!node) return false;
	if (expressionCarriesBinary(node, flow)) return true;
	if (node.type === 'CallExpression' || node.type === 'NewExpression') {
		return node.arguments.some((argument) => expressionCarriesBinary(argument, flow));
	}
	if (node.type === 'AwaitExpression' || node.type === 'ChainExpression') {
		return expressionProducesBinary(node.argument ?? node.expression, flow);
	}
	if (node.type === 'ConditionalExpression') {
		return expressionProducesBinary(node.consequent, flow) || expressionProducesBinary(node.alternate, flow);
	}
	if (node.type === 'LogicalExpression') {
		return expressionProducesBinary(node.left, flow) || expressionProducesBinary(node.right, flow);
	}
	if (node.type === 'SequenceExpression') {
		return node.expressions.some((expression) => expressionProducesBinary(expression, flow));
	}
	return false;
}

function functionReturnsBinary(fn, flow) {
	const scoped = functionScopedFlow(fn, flow);
	if (fn.type === 'ArrowFunctionExpression' && fn.body.type !== 'BlockStatement') {
		return expressionProducesBinary(fn.body, scoped);
	}
	let found = false;
	const visit = (node) => {
		if (found || !node || typeof node !== 'object') return;
		if (isFunctionNode(node)) return;
		if (node.type === 'ReturnStatement' && expressionProducesBinary(node.argument, scoped)) {
			found = true;
			return;
		}
		for (const [key, value] of Object.entries(node)) {
			if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
			if (Array.isArray(value)) {
				for (const child of value) visit(child);
			} else if (value && typeof value === 'object' && typeof value.type === 'string') {
				visit(value);
			}
		}
	};
	visit(fn.body);
	return found;
}

function functionYieldsBinary(fn, flow) {
	if (!fn.generator) return false;
	const scoped = functionScopedFlow(fn, flow);
	let found = false;
	walkOwnFunctionAst(fn.body, (node) => {
		if (node.type === 'YieldExpression' && expressionProducesBinary(node.argument, scoped)) found = true;
	});
	return found;
}

function functionCopiesBinary(fn, flow) {
	const scoped = functionScopedFlow(fn, flow);
	let found = false;
	walkOwnFunctionAst(fn.body, (node) => {
		if (found) return;
		if (node.type === 'TryStatement' && node.handler?.param &&
			patternContainsRestElement(node.handler.param) && explicitBinaryThrowEscapes(node.block, scoped)) {
			found = true;
			return;
		}
		if (node.type === 'VariableDeclarator' && restPatternCopiesBinary(node.id, node.init, scoped)) {
			found = true;
			return;
		}
		if (node.type === 'AssignmentExpression' && restPatternCopiesBinary(node.left, node.right, scoped)) {
			found = true;
			return;
		}
		if (node.type === 'SpreadElement' && expressionCarriesBinary(node.argument, scoped)) {
			found = true;
			return;
		}
		if (node.type === 'TaggedTemplateExpression' && taggedTemplateConsumesBinary(node, scoped)) {
			found = true;
			return;
		}
		if (node.type === 'NewExpression' && node.arguments.some((argument) => expressionCarriesBinary(argument, scoped))) {
			found = true;
			return;
		}
		if (node.type === 'MemberExpression' && memberFunctionSummaryHas(node, scoped, scoped.copyingGetters)) {
			found = true;
			return;
		}
		if (node.type !== 'CallExpression') return;
		if (callCopiesBinary(node, scoped) || node.arguments.some((argument) => expressionCarriesBinary(argument, scoped)) ||
			(node.callee.type === 'MemberExpression' && expressionCarriesBinary(node.callee.object, scoped))) {
			found = true;
		}
	});
	return found;
}

function setMemberValue(map, object, property, value) {
	let members = map.get(object);
	if (!members) {
		members = new Map();
		map.set(object, members);
	}
	if (!members.has(property)) members.set(property, value);
}

function containerMembers(container) {
	if (container.type === 'ObjectExpression') return container.properties;
	return container.body.body;
}

function memberFunction(member) {
	if (member.type === 'Property' || member.type === 'MethodDefinition') {
		return isFunctionNode(member.value) ? member.value : null;
	}
	return null;
}

function indexContainer(container, flow) {
	if (!container || flow.containers.has(container)) return;
	flow.containers.add(container);
	for (const member of containerMembers(container)) {
		if (member.type !== 'Property' && member.type !== 'MethodDefinition' &&
			member.type !== 'PropertyDefinition') continue;
		const name = propertyName(member) ?? '*';
		const fn = memberFunction(member);
		if (fn) setMemberValue(flow.memberFunctions, container, name, fn);
		const value = member.value;
		if (!fn && value) {
			setMemberValue(flow.memberValues, container, name, value);
		}
		if (!fn && (value?.type === 'ObjectExpression' || isClassNode(value))) {
			indexContainer(value, flow);
		}
	}
}

function collectLocalFlowBindings(fn, flow) {
	const assignments = [];
	const destructuredAssignments = [];
	walkAst(fn, (node) => {
		if (node.type === 'FunctionDeclaration' && node.id?.name) {
			flow.functionBindings.set(node.id.name, node);
			return;
		}
		if (node.type === 'ClassDeclaration' && node.id?.name) {
			flow.classBindings.set(node.id.name, node);
			indexContainer(node, flow);
			return;
		}
		if (node.type === 'ObjectExpression' || isClassNode(node)) indexContainer(node, flow);
		if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier') {
			assignments.push([node.id.name, node.init]);
		} else if (node.type === 'VariableDeclarator' && node.id.type === 'ObjectPattern') {
			destructuredAssignments.push([node.id, node.init]);
		} else if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier') {
			assignments.push([node.left.name, node.right]);
		} else if (node.type === 'AssignmentExpression' && node.left.type === 'ObjectPattern') {
			destructuredAssignments.push([node.left, node.right]);
		}
	});
	let changed = true;
	while (changed) {
		changed = false;
		for (const [name, value] of assignments) {
			const functionValue = resolveFunctionExpression(value, flow);
			if (functionValue && !flow.functionBindings.has(name)) {
				flow.functionBindings.set(name, functionValue);
				changed = true;
			}
			const objectValue = resolveContainerExpression(value, flow);
			if (objectValue && !flow.objectBindings.has(name)) {
				flow.objectBindings.set(name, objectValue);
				changed = true;
			}
			const classValue = isClassNode(value)
				? value
				: value?.type === 'Identifier' ? flow.classBindings.get(value.name) : null;
			if (classValue && !flow.classBindings.has(name)) {
				flow.classBindings.set(name, classValue);
				changed = true;
			}
		}
		for (const [pattern, value] of destructuredAssignments) {
			const container = resolveContainerExpression(value, flow);
			if (!container) continue;
			for (const property of pattern.properties) {
				if (property.type !== 'Property' || property.value.type !== 'Identifier') continue;
				const fnValue = memberValue(flow.memberFunctions, container, propertyName(property));
				if (fnValue && !flow.functionBindings.has(property.value.name)) {
					flow.functionBindings.set(property.value.name, fnValue);
					changed = true;
				}
			}
		}
	}
}

function classifyFunctionProducer(fn, flow) {
	let changed = false;
	if (!flow.returningFunctions.has(fn) && functionReturnsBinary(fn, flow)) {
		flow.returningFunctions.add(fn);
		changed = true;
	}
	if (!flow.yieldingFunctions.has(fn) && functionYieldsBinary(fn, flow)) {
		flow.yieldingFunctions.add(fn);
		changed = true;
	}
	const scoped = functionScopedFlow(fn, flow);
	if (!flow.throwingFunctions.has(fn) && explicitBinaryThrowEscapes(fn.body, scoped)) {
		flow.throwingFunctions.add(fn);
		changed = true;
	}
	if (!flow.copyingFunctions.has(fn) && functionCopiesBinary(fn, flow)) {
		flow.copyingFunctions.add(fn);
		changed = true;
	}
	return changed;
}

function classifyMemberProducer(container, member, flow) {
	const fn = memberFunction(member);
	if (!fn) return false;
	const name = propertyName(member) ?? '*';
	const isGetter = member.kind === 'get';
	let changed = classifyFunctionProducer(fn, flow);
	const returning = isGetter ? flow.binaryProperties : flow.returningMethods;
	const yielding = isGetter ? flow.binaryProperties : flow.yieldingMethods;
	const throwing = isGetter ? flow.throwingGetters : flow.throwingMethods;
	const copying = isGetter ? flow.copyingGetters : flow.copyingMethods;
	if ((flow.returningFunctions.has(fn) || flow.yieldingFunctions.has(fn))) {
		changed = addMemberSummary(returning, container, name) || changed;
	}
	if (flow.yieldingFunctions.has(fn)) changed = addMemberSummary(yielding, container, name) || changed;
	if (flow.throwingFunctions.has(fn)) changed = addMemberSummary(throwing, container, name) || changed;
	if (flow.copyingFunctions.has(fn)) changed = addMemberSummary(copying, container, name) || changed;
	return changed;
}

function classifyLocalBinaryProducers(flow) {
	let changed = false;
	for (const fn of new Set(flow.functionBindings.values())) {
		changed = classifyFunctionProducer(fn, flow) || changed;
	}
	for (const container of flow.containers) {
		for (const member of containerMembers(container)) {
			changed = classifyMemberProducer(container, member, flow) || changed;
		}
	}
	return changed;
}

function isBinaryRestDestructuring(node, flow, binaryCatchClauses) {
	if (node.type === 'VariableDeclarator') {
		return restPatternCopiesBinary(node.id, node.init, flow);
	}
	if (node.type === 'AssignmentExpression') {
		return restPatternCopiesBinary(node.left, node.right, flow);
	}
	if (node.type === 'ForOfStatement') {
		const patterns = node.left.type === 'VariableDeclaration'
			? node.left.declarations.map((declaration) => declaration.id)
			: [node.left];
		return patterns.some((pattern) => restPatternCopiesBinary(pattern, node.right, flow));
	}
	if (node.type === 'CatchClause') {
		return (binaryCatchClauses.has(node) && patternContainsRestElement(node.param)) ||
			patternHasBinaryRestDefault(node.param, flow);
	}
	return false;
}

function deriveBinaryFlow(fn, binaryValues) {
	const flow = {
		names: binaryValues,
		scalarIdentifiers: new WeakSet(),
		binaryCatchClauses: new Set(),
		functionBindings: new Map(),
		objectBindings: new Map(),
		classBindings: new Map(),
		containers: new Set(),
		memberValues: new WeakMap(),
		memberFunctions: new WeakMap(),
		returningFunctions: new Set(),
		yieldingFunctions: new Set(),
		throwingFunctions: new Set(),
		copyingFunctions: new Set(),
		binaryProperties: new WeakMap(),
		throwingGetters: new WeakMap(),
		copyingGetters: new WeakMap(),
		returningMethods: new WeakMap(),
		yieldingMethods: new WeakMap(),
		throwingMethods: new WeakMap(),
		copyingMethods: new WeakMap()
	};
	markScalarShadowIdentifiers(fn, flow);
	collectLocalFlowBindings(fn, flow);
	let changed = true;
	while (changed) {
		changed = classifyLocalBinaryProducers(flow);
		walkAst(fn, (node) => {
			let pattern = null;
			let value = null;
			let catchCarriesBinary = false;
			if (node.type === 'VariableDeclarator') {
				pattern = node.id;
				value = node.init;
			} else if (node.type === 'AssignmentExpression') {
				pattern = node.left;
				value = node.right;
			} else if (node.type === 'ForOfStatement') {
				pattern = node.left.type === 'VariableDeclaration' ? node.left.declarations[0]?.id : node.left;
				value = node.right;
			} else if (node.type === 'TryStatement' && node.handler?.param) {
				pattern = node.handler.param;
				catchCarriesBinary = explicitBinaryThrowEscapes(node.block, flow);
				if (catchCarriesBinary && !flow.binaryCatchClauses.has(node.handler)) {
					flow.binaryCatchClauses.add(node.handler);
					changed = true;
				}
			}
			if (!pattern) return;
			if (pattern.type === 'MemberExpression') {
				const container = resolveContainerExpression(pattern.object, flow);
				if (container && expressionCarriesBinary(value, flow)) {
					changed = addMemberSummary(flow.binaryProperties, container, memberName(pattern) ?? '*') || changed;
				}
				return;
			}
			const bindings = new Set();
			collectBinaryDefaultBindings(pattern, flow, bindings);
			if (catchCarriesBinary) collectBindingNames(pattern, bindings);
			else collectBinaryPatternBindings(pattern, value, flow, bindings);
			for (const name of bindings) {
				if (binaryValues.has(name)) continue;
				binaryValues.add(name);
				changed = true;
			}
		});
	}
	return flow;
}

function taggedTemplateConsumesBinary(node, flow) {
	if (node.type !== 'TaggedTemplateExpression') return false;
	if (expressionCarriesBinary(node.tag, flow)) return true;
	return node.quasi.expressions.some((expression) => expressionCarriesBinary(expression, flow));
}

function isZeroCopyViewCall(node, flow) {
	return node?.type === 'CallExpression' && node.callee.type === 'MemberExpression' &&
		memberName(node.callee) === 'subarray' && expressionCarriesBinary(node.callee.object, flow) &&
		!node.arguments.some((argument) => expressionCarriesBinary(argument, flow));
}

function containsDynamicProducer(node) {
	if (node?.type !== 'CallExpression' && node?.type !== 'NewExpression') return false;
	if (containsIdentifier(node.callee, new Set(['eval', 'Function', 'Proxy']))) return true;
	return node.callee.type === 'MemberExpression' &&
		node.callee.object?.type === 'Identifier' && node.callee.object.name === 'Reflect';
}

function isAllowedFanoutCall(node, codecVersionBinding = false) {
	if (node.callee.type === 'Identifier') {
		return node.callee.name === 'send' || node.callee.name === 'buildFrame' ||
			node.callee.name === 'buildGenFrame' ||
			(codecVersionBinding && node.callee.name === 'versionByte');
	}
	if (node.callee.type !== 'MemberExpression') return false;
	const object = node.callee.object;
	const property = memberName(node.callee);
	if (object?.type !== 'Identifier') return false;
	if (object.name === 'ws') return property === 'getUserData';
	if (object.name === 'subscriptions' || object.name === 'caps') return property === 'has';
	if (object.name === 'frames') return property === 'get' || property === 'set';
	if (object.name === 'io') {
		return property === 'isPoisoned' || property === 'ensureId' || property === 'poison' ||
			(property === 'getEnvelope' && node.arguments.length === 0);
	}
	return false;
}

function assertSendCopyAuthority(source) {
	const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
	const fn = namedFunction(ast, 'send');
	const gateBinding = hasDeliveryGateBinding(ast, fn);
	const flow = deriveBinaryFlow(fn, new Set(['value']));
	walkAst(fn, (node) => {
		if (isBinaryRestDestructuring(node, flow, flow.binaryCatchClauses)) {
			throw new Error('wire-fanout send rest-destructures outbound bytes');
		}
		if (taggedTemplateConsumesBinary(node, flow)) {
			throw new Error('wire-fanout send passes outbound bytes to a tagged-template consumer');
		}
		if (node.type === 'MemberExpression' && expressionCarriesBinary(node.object, flow)) {
			const property = memberName(node);
			if (property !== 'length' && property !== 'byteLength' && property !== 'byteOffset' &&
				property !== 'subarray') {
				throw new Error('wire-fanout send accesses outbound backing storage');
			}
		}
		if (node.type === 'SpreadElement' && expressionCarriesBinary(node.argument, flow)) {
			throw new Error('wire-fanout send spreads outbound bytes');
		}
		if (node.type === 'ForOfStatement' && expressionCarriesBinary(node.right, flow)) {
			throw new Error('wire-fanout send iterates outbound bytes');
		}
		if (node.type === 'NewExpression' && node.arguments.some((argument) => expressionCarriesBinary(argument, flow))) {
			throw new Error('wire-fanout send constructs an outbound byte copy');
		}
		if (node.type !== 'CallExpression') return;
		if (containsDynamicProducer(node) || callCopiesBinary(node, flow)) {
			throw new Error('wire-fanout send invokes an uncounted binary producer');
		}
		if (isZeroCopyViewCall(node, flow)) return;
		if (node.callee.type === 'MemberExpression') {
			const object = node.callee.object;
			const property = memberName(node.callee);
			if (object?.type === 'Identifier' && object.name === 'io' && property === 'send') return;
			if (object?.type === 'Identifier' && object.name === 'ws' && property === 'send') return;
			if (gateBinding && object?.type === 'Identifier' && object.name === 'deliveryAuthorization' &&
				property === 'send') return;
		}
		if (node.arguments.some((argument) => expressionCarriesBinary(argument, flow)) ||
			(node.callee.type === 'MemberExpression' && expressionCarriesBinary(node.callee.object, flow))) {
			throw new Error('wire-fanout send passes outbound bytes across an uncounted call boundary');
		}
	});
}

function assertDefaultFrameIOAuthority(source) {
	const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
	const allocate = namedFunction(ast, 'allocate');
	let allocations = 0;
	walkAst(allocate, (node) => {
		if (node.type !== 'NewExpression') return;
		const isDestination = node.callee.type === 'Identifier' && node.callee.name === 'Uint8Array' &&
			node.arguments.length === 1 && node.arguments[0].type === 'Identifier' && node.arguments[0].name === 'length';
		if (!isDestination) throw new Error('default frame allocator contains an uncounted allocation');
		allocations++;
	});
	if (allocations !== 1) {
		throw new Error(`default frame allocator must contain one allocation, got ${allocations}`);
	}

	const copy = namedFunction(ast, 'copy');
	const flow = deriveBinaryFlow(copy, new Set(['target', 'source']));
	let bulkCopies = 0;
	walkAst(copy, (node) => {
		if (isBinaryRestDestructuring(node, flow, flow.binaryCatchClauses)) {
			throw new Error('default frame copy rest-destructures frame bytes');
		}
		if (node.type === 'MemberExpression' && expressionCarriesBinary(node.object, flow)) {
			const property = memberName(node);
			if (property !== 'length' && property !== 'byteLength' && property !== 'byteOffset' &&
				property !== 'subarray' && property !== 'set') {
				throw new Error('default frame copy accesses binary backing storage');
			}
		}
		if (node.type === 'SpreadElement' && expressionCarriesBinary(node.argument, flow)) {
			throw new Error('default frame copy spreads frame bytes');
		}
		if (node.type === 'ForOfStatement' && expressionCarriesBinary(node.right, flow)) {
			throw new Error('default frame copy iterates frame bytes');
		}
		if (node.type === 'NewExpression' && node.arguments.some((argument) => expressionCarriesBinary(argument, flow))) {
			throw new Error('default frame copy constructs an uncounted binary copy');
		}
		if (node.type !== 'CallExpression') return;
		if (containsDynamicProducer(node) || callCopiesBinary(node, flow)) {
			throw new Error('default frame copy invokes an uncounted binary producer');
		}
		if (isZeroCopyViewCall(node, flow)) return;
		if (node.callee.type === 'MemberExpression' && memberName(node.callee) === 'set' &&
			node.callee.object?.type === 'Identifier' && node.callee.object.name === 'target' &&
			node.arguments.length === 2 && expressionCarriesBinary(node.arguments[0], flow)) {
			bulkCopies++;
			return;
		}
		if (node.arguments.some((argument) => expressionCarriesBinary(argument, flow)) ||
			(node.callee.type === 'MemberExpression' && expressionCarriesBinary(node.callee.object, flow))) {
			throw new Error('default frame copy passes bytes across an uncounted call boundary');
		}
	});
	if (bulkCopies !== 1) {
		throw new Error(`default frame copy must contain one bulk copy, got ${bulkCopies}`);
	}
}

function assertParseBinaryFrameAuthority(source) {
	const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
	const fn = namedFunction(ast, 'parseBinaryFrame');
	const flow = deriveBinaryFlow(fn, new Set(['bytes']));
	let readers = 0;
	let payloadViews = 0;
	walkAst(fn, (node) => {
		if (isBinaryRestDestructuring(node, flow, flow.binaryCatchClauses)) {
			throw new Error('binary frame parser rest-destructures inbound bytes');
		}
		if (node.type === 'MemberExpression' && expressionCarriesBinary(node.object, flow)) {
			const property = memberName(node);
			const isIndex = property !== null && /^\d+$/.test(property);
			if (!isIndex && property !== 'length' && property !== 'byteLength' && property !== 'byteOffset' &&
				property !== 'subarray') {
				throw new Error('binary frame parser accesses inbound backing storage');
			}
		}
		if (node.type === 'SpreadElement' && expressionCarriesBinary(node.argument, flow)) {
			throw new Error('binary frame parser spreads inbound bytes');
		}
		if (node.type === 'ForOfStatement' && expressionCarriesBinary(node.right, flow)) {
			throw new Error('binary frame parser iterates inbound bytes');
		}
		if (node.type === 'NewExpression') {
			const isReader = node.callee.type === 'Identifier' && node.callee.name === 'ByteReader' &&
				node.arguments.length === 1 && node.arguments[0].type === 'Identifier' && node.arguments[0].name === 'bytes';
			if (isReader) { readers++; return; }
			if (node.arguments.some((argument) => expressionCarriesBinary(argument, flow))) {
				throw new Error('binary frame parser constructs an inbound byte copy');
			}
		}
		if (node.type !== 'CallExpression') return;
		if (containsDynamicProducer(node) || callCopiesBinary(node, flow)) {
			throw new Error('binary frame parser invokes an uncounted binary producer');
		}
		if (isZeroCopyViewCall(node, flow)) { payloadViews++; return; }
		if (node.arguments.some((argument) => expressionCarriesBinary(argument, flow)) ||
			(node.callee.type === 'MemberExpression' && expressionCarriesBinary(node.callee.object, flow))) {
			throw new Error('binary frame parser passes bytes across an uncounted call boundary');
		}
	});
	if (readers !== 1 || payloadViews < 1) {
		throw new Error(`binary frame parser must contain one reader and a zero-copy payload view, got ${readers}/${payloadViews}`);
	}
	// The zero-copy parser passes the entire inbound view to the reader.
	// Inspect its constructor too, even if a copy is immediately discarded.
	const reader = ast.body.map(moduleEvaluationDeclaration).find(node =>
		node?.type === 'ClassDeclaration' && node.id?.name === 'ByteReader');
	const ctor = reader.body.body.find(method => method.kind === 'constructor').value;
	const input = ctor.params[0].name;
	walkAst(ctor.body, (node, parent) => {
		if (memberName(node) === 'buffer' && node.object.name === input) {
			if (parent.type === 'NewExpression' && parent.callee.name === 'DataView' && parent.arguments[0] === node) return;
			throw new Error('ByteReader constructor exposes the frame backing store');
		}
		if (node.type !== 'Identifier' || node.name !== input) return;
		if (parent.type === 'AssignmentExpression' && parent.right === node &&
			parent.left.object?.type === 'ThisExpression') return;
		if (parent.type === 'MemberExpression' && parent.object === node &&
			['buffer', 'byteOffset', 'byteLength', 'length'].includes(memberName(parent))) return;
		throw new Error('ByteReader constructor passes inbound bytes to an uncounted consumer');
	});
}

// A native brand check reads no payload bytes. Recognize its actual ESM
// binding, not merely its spelling: a local shadow or a different import must
// still be treated as an unknown consumer, including mutation-test extensions.
function hasNativeUint8ArrayBrandBinding(ast, fn) {
	const imported = ast.body.some(node => node.type === 'ImportDeclaration' &&
		node.source.value === 'node:util/types' && node.specifiers.some(specifier =>
			specifier.type === 'ImportSpecifier' && specifier.imported.name === 'isUint8Array' &&
			specifier.local.name === 'isUint8Array'));
	if (!imported) return false;
	const localBindings = new Set();
	walkAst(fn, node => {
		if (node.type === 'VariableDeclarator' || node.type === 'ClassDeclaration' || isFunctionNode(node)) {
			collectBindingNames(node.id, localBindings);
		}
		if (isFunctionNode(node)) for (const param of node.params) collectBindingNames(param, localBindings);
		if (node.type === 'CatchClause') collectBindingNames(node.param, localBindings);
	});
	return !localBindings.has('isUint8Array');
}

function hasCodecVersionBinding(ast, fn) {
	const imported = ast.body.some(node => node.type === 'ImportDeclaration' &&
		node.source.value === '../utils/codec-version.js' && node.specifiers.some(specifier =>
			specifier.type === 'ImportSpecifier' && specifier.imported.name === 'versionByte' &&
			specifier.local.name === 'versionByte'));
	if (!imported) return false;
	const localBindings = new Set();
	walkAst(fn, node => {
		if (node.type === 'VariableDeclarator' || node.type === 'ClassDeclaration' || isFunctionNode(node)) {
			collectBindingNames(node.id, localBindings);
		}
		if (isFunctionNode(node)) for (const param of node.params) collectBindingNames(param, localBindings);
		if (node.type === 'CatchClause') collectBindingNames(node.param, localBindings);
	});
	return !localBindings.has('versionByte');
}

function assertFanoutCopyAuthority(source, functionName) {
	const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
	const fn = namedFunction(ast, functionName);
	const nativeBrandBinding = hasNativeUint8ArrayBrandBinding(ast, fn);
	const codecVersionBinding = hasCodecVersionBinding(ast, fn);
	const gateBinding = hasDeliveryGateBinding(ast, fn);
	const borrowedBinding = hasDeliveryGateBinding(ast, fn, 'sendBorrowedFrame');
	const binaryValues = new Set(['payload', 'sharedPayload', 'frame']);
	const flow = deriveBinaryFlow(fn, binaryValues);
	const binaryCatchClauses = flow.binaryCatchClauses;

	const allowedConsumers = new Set([
		'buildBinaryFrame', 'buildBinaryGenerationFrame', 'buildFrame', 'buildGenFrame',
		'deliverStatelessWireFanout', 'send'
	]);
	walkAst(fn, (node) => {
		if (isBinaryRestDestructuring(node, flow, binaryCatchClauses)) {
			throw new Error(`${functionName} rest-destructures binary bytes outside buildBinaryFrame`);
		}
		if (node.type === 'MemberExpression' && memberFunctionSummaryHas(node, flow, flow.copyingGetters)) {
			throw new Error(`${functionName} invokes a local getter that copies binary bytes`);
		}
		if (taggedTemplateConsumesBinary(node, flow)) {
			throw new Error(`${functionName} passes binary bytes to an uncounted tagged-template consumer`);
		}
		if (node.type === 'MemberExpression' && node.object?.type === 'Identifier' && binaryValues.has(node.object.name)) {
			if (memberName(node) !== 'length' && memberName(node) !== 'subarray') {
				throw new Error(`${functionName} accesses binary backing storage outside buildBinaryFrame`);
			}
		}
		if (node.type === 'SpreadElement' && expressionCarriesBinary(node.argument, flow)) {
			throw new Error(`${functionName} spreads binary bytes outside buildBinaryFrame`);
		}
		if (node.type === 'NewExpression' && node.arguments.some((arg) => expressionCarriesBinary(arg, flow))) {
			throw new Error(`${functionName} constructs a binary copy outside buildBinaryFrame`);
		}
		if (functionName === 'deliverStatelessWireFanout' && node.type === 'NewExpression') {
			const isFrameMap = node.callee.type === 'Identifier' && node.callee.name === 'Map' && node.arguments.length === 0;
			if (!isFrameMap) throw new Error(`${functionName} contains an unapproved constructor`);
		}
		if ((node.type === 'CallExpression' || node.type === 'NewExpression') && containsDynamicProducer(node)) {
			throw new Error(`${functionName} invokes a dynamic producer outside its copy authority`);
		}
		if (functionName === 'deliverStatelessWireFanout' && node.type === 'CallExpression' &&
			!isZeroCopyViewCall(node, flow) && !isAllowedFanoutCall(node, codecVersionBinding)) {
			throw new Error(`${functionName} contains a call outside its frame-delivery allowlist`);
		}
		if (node.type === 'CallExpression' &&
			(node.callee.type === 'Identifier' && node.callee.name === 'eval' || callCopiesBinary(node, flow))) {
			throw new Error(`${functionName} invokes an uncounted local binary producer`);
		}
		if (node.type !== 'CallExpression' || !node.arguments.some((arg) => expressionCarriesBinary(arg, flow))) return;
		if (node.callee.type === 'Identifier' && allowedConsumers.has(node.callee.name)) return;
		if (borrowedBinding && node.callee.type === 'Identifier' && node.callee.name === 'sendBorrowedFrame') return;
		if (nativeBrandBinding && node.callee.type === 'Identifier' &&
			node.callee.name === 'isUint8Array' && node.arguments.length === 1) return;
		if (node.callee.type === 'MemberExpression') {
			const object = node.callee.object;
			const property = memberName(node.callee);
			if (object?.type === 'Identifier' && object.name === 'ws' && property === 'send') return;
			if (object?.type === 'Identifier' && object.name === 'app' && property === 'publish') return;
			if (gateBinding && object?.type === 'Identifier' && object.name === 'deliveryAuthorization' &&
				(property === 'send' || property === 'publish')) return;
			if (object?.type === 'Identifier' && object.name === 'console' && property === 'log') return;
			if (object?.type === 'Identifier' && (object.name === 'frames' || object.name === 'sharedFrameById') && property === 'set') return;
		}
		throw new Error(`${functionName} passes binary bytes to an uncounted consumer`);
	});
}

// The delivery boundary is a counted consumer only under the name its module
// imports: a local rebinding could route the bytes anywhere.
function hasDeliveryGateBinding(ast, fn, name = 'deliveryAuthorization') {
	const imported = ast.body.some(node => node.type === 'ImportDeclaration' &&
		node.source.value === './delivery-authorization.js' && node.specifiers.some(specifier =>
			specifier.type === 'ImportSpecifier' && specifier.imported.name === name &&
			specifier.local.name === name));
	if (!imported) return false;
	const localBindings = new Set();
	walkAst(fn, node => {
		if (node.type === 'VariableDeclarator' || node.type === 'ClassDeclaration' || isFunctionNode(node)) {
			collectBindingNames(node.id, localBindings);
		}
		if (isFunctionNode(node)) for (const param of node.params) collectBindingNames(param, localBindings);
		if (node.type === 'CatchClause') collectBindingNames(node.param, localBindings);
	});
	return !localBindings.has(name);
}

// The imported name must resolve to one boundary built by the checked factory.
function assertDeliveryGateSingleton(source) {
	const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
	const factoryImported = ast.body.some(node => node.type === 'ImportDeclaration' &&
		node.source.value === '../utils/delivery-authorization.js' && node.specifiers.length === 1 &&
		node.specifiers[0].type === 'ImportSpecifier' &&
		node.specifiers[0].imported.name === 'createDeliveryAuthorization' &&
		node.specifiers[0].local.name === 'createDeliveryAuthorization');
	const exported = ast.body.filter(node => node.type === 'ExportNamedDeclaration' &&
		node.declaration?.declarations?.some(decl => decl.id.name === 'deliveryAuthorization'));
	const declaration = exported.length === 1 ? exported[0].declaration : null;
	const declarator = declaration?.type === 'VariableDeclaration' && declaration.kind === 'const' &&
		declaration.declarations.length === 1 ? declaration.declarations[0] : null;
	if (!factoryImported || declarator?.id.name !== 'deliveryAuthorization' ||
		declarator.init?.type !== 'CallExpression' || declarator.init.callee.type !== 'Identifier' ||
		declarator.init.callee.name !== 'createDeliveryAuthorization') {
		throw new Error('the delivery boundary is not the checked factory instance');
	}
}

// The delivery boundary holds frames for one socket while a policy decides
// them, so it retains every frame the fan-out paths hand it. It may keep a
// frame by reference and give it to the transport; it may not copy one. Text
// frames are parsed for the policy only in `describe`, once, after its binary
// branch has returned.
//
// Frames are followed by binding, not by name: from each entry point's frame
// parameter (by position), through every local call (argument position to
// parameter), alias, destructuring (at any depth, parameters included) and the
// object properties they are stored under. The objects that hold a frame are
// followed the same way: the held entry `entryOf` builds, the queue it is
// pushed onto, any object a frame or holder is assigned onto as a property, any
// object literal carrying one, and every object containing a holder (the
// backlog, the backlog map). A holder is followed in both directions: an alias
// of one, the argument a local callee stores a frame on, the default of a
// holder parameter, and whatever a local function returns into a holder are
// holders too, and iterating a holder binds what it holds (of a map entry, its
// value). A frame or holder is stored only in a binding the module declares or
// on an object rooted in one, never on a global, an import or `this`, and
// never on an object the module was handed (a parameter, or a local bound to
// one) but the parse cache, as `cache.payload` in `messagesOf`. Every
// use of a frame or a holder is then checked against an allow-list; anything
// else (`arguments`, a literal wrapping either, a return from anything but a
// local function, a computed read other than the queue head, a computed
// destructuring key, a compound assignment, a holder method other than the
// queue's and the map's, an unknown callee) fails. A logical, conditional,
// assignment or sequence expression is checked where its value goes, and a
// comparison with null may be loose.
//
// What `describe` answers is the frame's parse, followed the same way through
// bindings, calls, returns and the parse cache's `messages`. It is bound,
// compared, handed to a local function or returned by one, counted, stored only
// as `cache.messages` in `messagesOf`, and read element by element only in
// `decide`, each element going to the policy; any other use fails.
//
// Sink receivers and callees are trusted only as the bindings the module
// declares for them, so a local rebinding of one fails too. `ws.send` and
// `app.publish` are trusted only on the `ws` or `app` parameter of the
// functions that send. The `ws`, `app` and `connections` parameters are
// declared only as plain parameters of the module's functions or of the
// boundary's methods, and each local call passes them the caller's own binding
// of that name, or a `socket` iterated from `connections` or the backlog map;
// nothing else binds `socket`. A local function is only ever called by name,
// never handed on as a value, so every argument it receives is checked here.
//
// This analysis follows the binding and call shapes used in this module.
const GATE_COPYING_CONSTRUCTORS = new Set([
	'Uint8Array', 'Uint8ClampedArray', 'Int8Array', 'Uint16Array', 'Int16Array', 'Uint32Array', 'Int32Array',
	'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array', 'ArrayBuffer', 'SharedArrayBuffer',
	'DataView', 'Buffer', 'Blob', 'TextDecoder', 'TextEncoder'
]);
const GATE_COPYING_METHODS = new Set([
	'slice', 'subarray', 'from', 'of', 'concat', 'copyWithin', 'set', 'fill', 'alloc', 'allocUnsafe',
	'allocUnsafeSlow', 'copy', 'decode', 'encode', 'toString', 'transfer', 'map', 'filter', 'join'
]);
const GATE_FRAME_ENTRY_POINTS = Object.freeze({ send: 1, sendReplaceable: 1, control: 1, publish: 3 });
// The one place a frame is wrapped in a literal: the held entry it is queued in.
const GATE_ENTRY_CONSTRUCTOR = 'entryOf';
// The parser whose answer is derived frame data, the policy it is shown to,
// the one function reading it element by element, and the parse cache: the
// binding its owner stores a frame and that frame's parse on.
const GATE_PARSER = 'describe';
const GATE_POLICY = 'authorize';
const GATE_POLICY_CALLER = 'decide';
const GATE_PARSE_CACHE = Object.freeze({ owner: 'messagesOf', binding: 'cache', frame: 'payload', parse: 'messages' });
// The methods a holder (the queue, the backlog map) may be called with, those
// that store a value into it, and those that answer with it or its contents.
const GATE_HOLDER_METHODS = new Set(['push', 'splice', 'get', 'set', 'has', 'delete']);
const GATE_HOLDER_STORES = new Set(['push', 'splice', 'set']);
const GATE_HOLDER_READS = new Set(['get', 'splice', 'set']);
// The size check every frame passes (oversized-report.js).
const GATE_SIZE_CHECK = 'checkSize';
// Parameters carrying the caller's transport objects, never otherwise bound.
const GATE_SOCKET_PARAMETERS = new Set(['ws', 'app', 'connections']);
// The binding a connection loop iterates sockets as.
const GATE_SOCKET_LOOP = 'socket';
// Each sink by its receiver: the method a frame leaves by, and the functions
// whose own parameter the receiver must be.
const GATE_SINKS = new Map([
	['ws', { method: 'send', functions: new Set(['admit', 'transmit', 'send', 'sendReplaceable', 'control']) }],
	['app', { method: 'publish', functions: new Set(['publish']) }]
]);
// Globals trusted as sinks, never rebound.
const GATE_SINK_GLOBALS = new Set(['Buffer', 'JSON']);
// Assignments that store their right side unchanged.
const GATE_STORING_OPERATORS = new Set(['=', '&&=', '||=', '??=']);
// The expression kinds a frame or holder is checked in.
const GATE_VALUE_NODES = new Set([
	'Identifier', 'MemberExpression', 'CallExpression', 'ObjectExpression', 'LogicalExpression',
	'ConditionalExpression', 'AssignmentExpression', 'SequenceExpression'
]);

function walkScoped(node, visit, parent = null, stack = [node]) {
	if (!node || typeof node !== 'object') return;
	visit(node, parent, stack);
	const inner = isFunctionNode(node) ? [...stack, node] : stack;
	for (const [key, value] of Object.entries(node)) {
		if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
		if (Array.isArray(value)) {
			for (const child of value) walkScoped(child, visit, node, inner);
		} else if (value && typeof value === 'object' && typeof value.type === 'string') {
			walkScoped(value, visit, node, inner);
		}
	}
}

function gateParamName(param) {
	if (param?.type === 'Identifier') return param.name;
	if (param?.type === 'AssignmentPattern' && param.left.type === 'Identifier') return param.left.name;
	return null;
}

function gatePatternNames(pattern, names = []) {
	if (!pattern) return names;
	if (pattern.type === 'Identifier') names.push(pattern.name);
	else if (pattern.type === 'AssignmentPattern') gatePatternNames(pattern.left, names);
	else if (pattern.type === 'ObjectPattern') for (const property of pattern.properties) gatePatternNames(property.value ?? property.argument, names);
	else if (pattern.type === 'ArrayPattern') for (const element of pattern.elements) gatePatternNames(element, names);
	else if (pattern.type === 'RestElement') gatePatternNames(pattern.argument, names);
	return names;
}

function gateKeyName(property) {
	if (!property.computed) return property.key.name ?? property.key.value;
	return property.key.type === 'Literal' && typeof property.key.value === 'string' ? property.key.value : null;
}

// `queue[backlog.head]` or `queue[backlog.head++]`: the one computed read a
// holder allows.
function isQueueHead(node) {
	const key = node.property;
	const head = key.type === 'UpdateExpression' ? key.argument : key;
	return head.type === 'MemberExpression' && !head.computed && head.property.name === 'head' &&
		head.object.type === 'Identifier' && head.object.name === 'backlog';
}

// Every lexical binding the module declares, by name.
function gateBindings(ast) {
	const counts = new Map();
	const add = (name) => counts.set(name, (counts.get(name) ?? 0) + 1);
	walkAst(ast, (node) => {
		if (node.type === 'VariableDeclarator') for (const name of gatePatternNames(node.id)) add(name);
		if ((node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') && node.id) add(node.id.name);
		if (node.type === 'CatchClause' && node.param) for (const name of gatePatternNames(node.param)) add(name);
		if (node.type === 'ImportSpecifier' || node.type === 'ImportDefaultSpecifier' || node.type === 'ImportNamespaceSpecifier') add(node.local.name);
		if (isFunctionNode(node)) {
			for (const param of node.params) for (const name of gatePatternNames(param)) add('param:' + name);
		}
		if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier') add('assign:' + node.left.name);
	});
	return counts;
}

function gateFlow(ast) {
	const functions = new Map();
	const methods = new Set();
	walkAst(ast, (node) => {
		let name = null;
		let fn = null;
		if (node.type === 'FunctionDeclaration' && node.id) { name = node.id.name; fn = node; }
		if (node.type === 'Property' && !node.computed && isFunctionNode(node.value)) { name = node.key.name ?? node.key.value; fn = node.value; methods.add(name); }
		if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && isFunctionNode(node.init)) { name = node.id.name; fn = node.init; }
		if (name === null) return;
		// A name is one function, or calls to it could reach another unseen.
		if (functions.has(name)) throw new Error(`delivery boundary declares two functions named ${name}`);
		functions.set(name, fn);
	});
	// Sink receivers and callees are what the module declares for them.
	const bindings = gateBindings(ast);
	for (const name of GATE_SOCKET_PARAMETERS) {
		if ((bindings.get(name) ?? 0) > 0 || (bindings.get('assign:' + name) ?? 0) > 0) throw new Error(`delivery boundary rebinds ${name}`);
	}
	for (const name of GATE_SINK_GLOBALS) {
		if ((bindings.get(name) ?? 0) > 0 || (bindings.get('assign:' + name) ?? 0) > 0) throw new Error(`delivery boundary rebinds ${name}`);
	}
	if (bindings.get('backlogs') !== 1 || (bindings.get('param:backlogs') ?? 0) > 0 || (bindings.get('assign:backlogs') ?? 0) > 0) {
		throw new Error('delivery boundary rebinds backlogs');
	}
	// The module's own functions are trusted callees; methods of the returned
	// object are entry points, never called by a bare name.
	const callables = new Map([...functions].filter(([name]) => !methods.has(name)));
	for (const name of callables.keys()) {
		if ((bindings.get(name) ?? 0) !== 1 || (bindings.get('param:' + name) ?? 0) > 0 ||
			(bindings.get('assign:' + name) ?? 0) > 0) {
			throw new Error(`delivery boundary rebinds ${name}`);
		}
	}

	// The scope (a function, or the module) declaring each name, and the names
	// the module imports.
	const declared = new Map();
	const imported = new Set();
	const declare = (scope, name) => {
		let names = declared.get(scope);
		if (!names) declared.set(scope, names = new Set());
		names.add(name);
	};
	// Every node in walk order with its parent and scope chain, collected once
	// and replayed by each later pass.
	const visits = [];
	const replay = (visit) => { for (const [node, parent, stack] of visits) visit(node, parent, stack); };
	// Each function's parameter names, and every value a plain binding is given.
	const parameters = new Map();
	const definitions = [];
	// The values each function returns, with the scope chain they are read in.
	const returns = new Map();
	const addReturn = (fn, value, stack) => {
		if (!returns.has(fn)) returns.set(fn, []);
		returns.get(fn).push({ value, stack });
	};
	walkScoped(ast, (node, parent, stack) => {
		visits.push([node, parent, stack]);
		const scope = stack.at(-1);
		if (node.type === 'VariableDeclarator') for (const name of gatePatternNames(node.id)) declare(scope, name);
		if ((node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') && node.id) declare(scope, node.id.name);
		if (node.type === 'CatchClause' && node.param) for (const name of gatePatternNames(node.param)) declare(scope, name);
		if (node.type === 'ImportSpecifier' || node.type === 'ImportDefaultSpecifier' || node.type === 'ImportNamespaceSpecifier') {
			declare(scope, node.local.name);
			imported.add(node.local.name);
		}
		if (isFunctionNode(node)) {
			for (const param of node.params) {
				for (const name of gatePatternNames(param)) {
					declare(node, name);
					if (!parameters.has(node)) parameters.set(node, new Set());
					parameters.get(node).add(name);
				}
			}
			if (node.type === 'FunctionExpression' && node.id) declare(node, node.id.name);
			if (node.type === 'ArrowFunctionExpression' && node.body.type !== 'BlockStatement') addReturn(node, node.body, [...stack, node]);
		}
		if (node.type === 'ReturnStatement' && node.argument && isFunctionNode(scope)) addReturn(scope, node.argument, stack);
		if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) definitions.push({ name: node.id.name, value: node.init, stack });
		if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier') definitions.push({ name: node.left.name, value: node.right, stack });
	});
	const declaringScope = (name, stack) => {
		for (let i = stack.length - 1; i >= 0; i--) if (declared.get(stack[i])?.has(name)) return stack[i];
		return null;
	};
	// A name bound outside the module: undeclared, or imported.
	const external = (name, stack) => {
		const scope = declaringScope(name, stack);
		return scope === null || (scope === ast && imported.has(name));
	};
	// The bindings a value is an object of: a member's object, either branch.
	const roots = (node) => {
		if (!node) return [];
		if (node.type === 'Identifier') return [node];
		if (node.type === 'MemberExpression') return roots(node.object);
		if (node.type === 'LogicalExpression') return [...roots(node.left), ...roots(node.right)];
		if (node.type === 'ConditionalExpression') return [...roots(node.consequent), ...roots(node.alternate)];
		if (node.type === 'AssignmentExpression') return roots(node.right);
		if (node.type === 'SequenceExpression') return roots(node.expressions.at(-1));
		if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && !node.callee.computed &&
			GATE_HOLDER_READS.has(node.callee.property.name)) return roots(node.callee.object);
		return [];
	};
	// A binding holding an object the module was handed: a parameter, or a
	// local bound to one.
	const handed = (name, stack, seen = new Set()) => {
		const scope = declaringScope(name, stack);
		if (scope === null) return false;
		if (parameters.get(scope)?.has(name)) return true;
		const key = `${name}@${scope.start}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return definitions.some((definition) => definition.name === name &&
			declaringScope(name, definition.stack) === scope &&
			roots(definition.value).some((root) => handed(root.name, definition.stack, seen)));
	};

	const frames = new Map();
	const holders = new Map();
	const frameProperties = new Set();
	const holderProperties = new Set();
	// The local functions whose result is a holder, and those whose returned
	// values were marked as aliases of one.
	const holderResults = new Set();
	// What `describe` answers: the logical messages parsed from a frame, as
	// bindings, properties, element reads, and the local functions returning them.
	const parsed = new Map();
	const parsedProperties = new Set();
	const parsedResults = new Set();
	const returnedInto = new Set();
	let changed = true;
	const mark = (table, scope, name) => {
		if (!scope || !name) return;
		let names = table.get(scope);
		if (!names) table.set(scope, names = new Set());
		if (!names.has(name)) { names.add(name); changed = true; }
	};
	const markProperty = (set, name) => {
		if (name && !set.has(name)) { set.add(name); changed = true; }
	};
	// A name is marked in the scope declaring it, so a write from a closure
	// reaches every use; an undeclared name is marked for the whole module.
	const markName = (table, name, stack) => mark(table, declaringScope(name, stack) ?? stack[0], name);
	const bound = (table, node, stack) => stack.some((scope) => table.get(scope)?.has(node.name));
	const memberName = (node) => (node.computed ? (node.property.type === 'Literal' ? node.property.value : null) : node.property.name);
	const isFrame = (node, stack) => {
		if (!node) return false;
		if (node.type === 'Identifier') return bound(frames, node, stack);
		if (node.type === 'MemberExpression') return frameProperties.has(memberName(node));
		if (node.type === 'LogicalExpression') return isFrame(node.left, stack) || isFrame(node.right, stack);
		if (node.type === 'ConditionalExpression') return isFrame(node.consequent, stack) || isFrame(node.alternate, stack);
		if (node.type === 'AssignmentExpression') return isFrame(node.right, stack);
		if (node.type === 'SequenceExpression') return isFrame(node.expressions.at(-1), stack);
		return false;
	};
	const isParsed = (node, stack) => {
		if (!node) return false;
		if (node.type === 'Identifier') return bound(parsed, node, stack);
		if (node.type === 'MemberExpression') {
			return parsedProperties.has(memberName(node)) || (node.computed && isParsed(node.object, stack));
		}
		if (node.type === 'CallExpression') {
			return node.callee.type === 'Identifier' &&
				(node.callee.name === GATE_PARSER || parsedResults.has(node.callee.name));
		}
		if (node.type === 'LogicalExpression') return isParsed(node.left, stack) || isParsed(node.right, stack);
		if (node.type === 'ConditionalExpression') return isParsed(node.consequent, stack) || isParsed(node.alternate, stack);
		if (node.type === 'AssignmentExpression') return isParsed(node.right, stack);
		if (node.type === 'SequenceExpression') return isParsed(node.expressions.at(-1), stack);
		return false;
	};
	const isHolder = (node, stack) => {
		if (!node) return false;
		if (node.type === 'Identifier') return bound(holders, node, stack);
		if (node.type === 'MemberExpression') {
			if (holderProperties.has(memberName(node))) return true;
			return node.computed && isHolder(node.object, stack) && node.property.type !== 'Literal';
		}
		if (node.type === 'CallExpression') {
			const callee = node.callee;
			if (callee.type === 'Identifier') return callee.name === GATE_ENTRY_CONSTRUCTOR || holderResults.has(callee.name);
			return callee.type === 'MemberExpression' && !callee.computed && GATE_HOLDER_READS.has(callee.property.name) &&
				isHolder(callee.object, stack);
		}
		if (node.type === 'ObjectExpression') {
			return node.properties.some((property) => property.type === 'Property' &&
				(isFrame(property.value, stack) || isHolder(property.value, stack)));
		}
		if (node.type === 'LogicalExpression') return isHolder(node.left, stack) || isHolder(node.right, stack);
		if (node.type === 'ConditionalExpression') return isHolder(node.consequent, stack) || isHolder(node.alternate, stack);
		if (node.type === 'AssignmentExpression') return isHolder(node.right, stack);
		if (node.type === 'SequenceExpression') return isHolder(node.expressions.at(-1), stack);
		return false;
	};
	// Every binding and property an object holding a frame is reached by: its
	// aliases, what contains it, and what a local function returned it from.
	const markAlias = (node, stack) => {
		if (!node) return;
		if (node.type === 'Identifier') {
			if (node.name !== 'undefined' || declaringScope(node.name, stack) !== null) markName(holders, node.name, stack);
		} else if (node.type === 'MemberExpression') {
			if (!node.computed || typeof node.property.value === 'string') markProperty(holderProperties, memberName(node));
			markAlias(node.object, stack);
		} else if (node.type === 'CallExpression') {
			const callee = node.callee;
			if (callee.type === 'Identifier' && callables.has(callee.name)) {
				if (returnedInto.has(callee.name)) return;
				returnedInto.add(callee.name);
				for (const { value, stack: inner } of returns.get(callables.get(callee.name)) ?? []) markAlias(value, inner);
			} else if (callee.type === 'MemberExpression' && !callee.computed && GATE_HOLDER_READS.has(callee.property.name)) {
				markAlias(callee.object, stack);
			}
		} else if (node.type === 'LogicalExpression') {
			markAlias(node.left, stack);
			markAlias(node.right, stack);
		} else if (node.type === 'ConditionalExpression') {
			markAlias(node.consequent, stack);
			markAlias(node.alternate, stack);
		} else if (node.type === 'AssignmentExpression') {
			markAlias(node.left, stack);
			markAlias(node.right, stack);
		} else if (node.type === 'SequenceExpression') {
			markAlias(node.expressions.at(-1), stack);
		}
	};
	const holdsTarget = (target, stack) => (target.type === 'Identifier' ? bound(holders, target, stack) :
		target.type === 'MemberExpression' && isHolder(target, stack));
	// `held`: the value destructured is a holder, so each element of it is one.
	const bindPattern = (pattern, stack, held = false) => {
		if (!pattern) return;
		if (pattern.type === 'Identifier') { if (held) markName(holders, pattern.name, stack); return; }
		if (pattern.type === 'AssignmentPattern') { bindPattern(pattern.left, stack, held); return; }
		if (pattern.type === 'ArrayPattern') { for (const element of pattern.elements) bindPattern(element, stack, held); return; }
		if (pattern.type !== 'ObjectPattern') return;
		for (const property of pattern.properties) {
			if (property.type !== 'Property') continue;
			const key = gateKeyName(property);
			if (frameProperties.has(key)) for (const name of gatePatternNames(property.value)) markName(frames, name, stack);
			else if (holderProperties.has(key)) for (const name of gatePatternNames(property.value)) markName(holders, name, stack);
			else bindPattern(property.value, stack);
		}
	};
	for (const [name, index] of Object.entries(GATE_FRAME_ENTRY_POINTS)) {
		const fn = functions.get(name);
		if (!fn) throw new Error(`delivery boundary has no ${name} entry point`);
		mark(frames, fn, gateParamName(fn.params[index]));
	}
	while (changed) {
		changed = false;
		replay((node, parent, stack) => {
			if (isFunctionNode(node)) for (const param of node.params) bindPattern(param, [...stack, node]);
			if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && callables.has(node.callee.name)) {
				const fn = callables.get(node.callee.name);
				node.arguments.forEach((argument, index) => {
					const param = fn.params[index];
					const name = gateParamName(param);
					if (isFrame(argument, stack)) mark(frames, fn, name);
					if (isParsed(argument, stack)) mark(parsed, fn, name);
					if (isHolder(argument, stack)) {
						mark(holders, fn, name);
						bindPattern(param, [fn], true);
					}
					// An object the callee holds a frame on is the caller's argument.
					if (name && holders.get(fn)?.has(name)) markAlias(argument, stack);
				});
			}
			// A frame or holder stored into a queue or map makes it a holder.
			if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && !node.callee.computed &&
				GATE_HOLDER_STORES.has(node.callee.property.name) &&
				node.arguments.some((argument) => isHolder(argument, stack) || isFrame(argument, stack))) {
				markAlias(node.callee.object, stack);
			}
			if (node.type === 'VariableDeclarator') {
				if (node.id.type === 'Identifier' && isFrame(node.init, stack)) markName(frames, node.id.name, stack);
				if (node.id.type === 'Identifier' && isParsed(node.init, stack)) markName(parsed, node.id.name, stack);
				bindPattern(node.id, stack, isHolder(node.init, stack));
				if (node.id.type === 'Identifier' && bound(holders, node.id, stack)) markAlias(node.init, stack);
			}
			if (node.type === 'AssignmentExpression') {
				const stored = isFrame(node.right, stack) || isHolder(node.right, stack);
				if (node.left.type === 'Identifier' && isFrame(node.right, stack)) markName(frames, node.left.name, stack);
				if (node.left.type === 'Identifier' && isParsed(node.right, stack)) markName(parsed, node.left.name, stack);
				if (node.left.type === 'MemberExpression') {
					const key = node.left.computed ? node.left.property.value : node.left.property.name;
					if (isFrame(node.right, stack)) markProperty(frameProperties, key);
					if (isParsed(node.right, stack)) markProperty(parsedProperties, key);
					if (isHolder(node.right, stack)) markProperty(holderProperties, key);
					// The object a frame or holder is assigned onto holds it.
					if (stored) markAlias(node.left.object, stack);
				}
				bindPattern(node.left, stack, isHolder(node.right, stack));
				if (holdsTarget(node.left, stack)) markAlias(node.right, stack);
			}
			if (node.type === 'AssignmentPattern' && holdsTarget(node.left, stack)) markAlias(node.right, stack);
			if (node.type === 'Property' && parent?.type === 'ObjectExpression') {
				if (isFrame(node.value, stack)) markProperty(frameProperties, gateKeyName(node));
				if (isHolder(node.value, stack)) markProperty(holderProperties, gateKeyName(node));
				if (holderProperties.has(gateKeyName(node))) markAlias(node.value, stack);
			}
			// Iterating a holder binds what it holds; a map entry binds its value.
			if (node.type === 'ForOfStatement' && isHolder(node.right, stack)) {
				const target = node.left.type === 'VariableDeclaration' ? node.left.declarations[0]?.id : node.left;
				if (target?.type === 'ArrayPattern') for (const element of target.elements.slice(1)) bindPattern(element, stack, true);
				else bindPattern(target, stack, true);
			}
		});
		for (const [name, fn] of callables) {
			if (!holderResults.has(name) && (returns.get(fn) ?? []).some(({ value, stack }) => isHolder(value, stack))) {
				holderResults.add(name);
				changed = true;
			}
			if (!parsedResults.has(name) && (returns.get(fn) ?? []).some(({ value, stack }) => isParsed(value, stack))) {
				parsedResults.add(name);
				changed = true;
			}
		}
	}
	return { isFrame, isHolder, isParsed, functions, callables, bindings, declaringScope, external, handed, replay };
}

function assertDeliveryGateCopyAuthority(source) {
	const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
	const describe = namedFunction(ast, 'describe');
	const first = describe.body.body[0];
	const binaryBranch = first?.type === 'IfStatement' && first.test.type === 'Identifier' &&
		first.test.name === 'binary' && first.consequent.type === 'BlockStatement' && !first.alternate
		? first.consequent.body : null;
	if (!binaryBranch || binaryBranch.at(-1)?.type !== 'ReturnStatement') {
		throw new Error('delivery boundary parses a frame before its binary branch returns');
	}
	let parses = 0;
	walkAst(describe, (node) => {
		if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && memberName(node.callee) === 'parse' &&
			node.callee.object.type === 'Identifier' && node.callee.object.name === 'JSON') parses++;
	});
	if (parses !== 1) throw new Error('delivery boundary parses a frame more than once');
	const { isFrame, isHolder, isParsed, functions, callables, bindings, declaringScope, external, handed, replay } = gateFlow(ast);
	// `cache.payload = payload` or `cache.messages = messages` in the parse cache's owner.
	const cacheStore = (node, stack, field) => stack.at(-1) === functions.get(GATE_PARSE_CACHE.owner) &&
		node.left.type === 'MemberExpression' && !node.left.computed && node.left.object.type === 'Identifier' &&
		node.left.object.name === GATE_PARSE_CACHE.binding && node.left.property.name === field &&
		node.right.type === 'Identifier' && node.right.name === field;
	const patternProperties = new Set();
	const entryProperties = new Set();
	walkAst(ast, (node) => {
		if (node.type === 'ObjectPattern') for (const property of node.properties) patternProperties.add(property);
	});
	const entryConstructor = functions.get(GATE_ENTRY_CONSTRUCTOR);
	if (entryConstructor) {
		walkAst(entryConstructor, (node) => {
			if (node.type === 'ReturnStatement' && node.argument?.type === 'ObjectExpression') {
				for (const property of node.argument.properties) entryProperties.add(property);
			}
		});
	}
	// The functions a socket parameter may be declared by: the module's own,
	// and the methods of the object the entry points belong to.
	let boundary = null;
	walkAst(ast, (node) => {
		if (node.type === 'ObjectExpression' && node.properties.some((property) => property.value === functions.get('send'))) boundary = node;
	});
	const socketFunctions = new Set([...callables.values(), ...(boundary?.properties ?? []).map((property) => property.value)]);
	const localFunctions = new Set(callables.values());
	// Deferred operation failures retain the deciding socket through local
	// aliases. Admit only aliases whose EVERY assignment is null or another
	// proven socket; an unrelated object with a send method is still foreign.
	const socketDefinitions = [];
	replay((node, _parent, stack) => {
		if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) {
			socketDefinitions.push({ name: node.id.name, value: node.init, stack });
		} else if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier') {
			socketDefinitions.push({ name: node.left.name, value: node.right, stack });
		}
	});
	const socketAlias = (node, stack, seen = new Set()) => {
		if (node?.type === 'Literal' && node.value === null) return true;
		if (node?.type !== 'Identifier') return false;
		const scope = declaringScope(node.name, stack);
		if (scope === null) return false;
		if (node.name === 'ws' && socketFunctions.has(scope)) return true;
		if (node.name === GATE_SOCKET_LOOP) return true;
		const key = node.name + '@' + scope.start;
		if (seen.has(key)) return true;
		seen.add(key);
		const writes = socketDefinitions.filter(definition => definition.name === node.name &&
			declaringScope(definition.name, definition.stack) === scope);
		return writes.length > 0 && writes.every(definition => socketAlias(definition.value, definition.stack, new Set(seen)));
	};
	// `socket` is bound only by a loop over the caller's connections, or over
	// the backlog map as its key.
	let socketLoops = 0;
	replay((node, parent, stack) => {
		if (node.type !== 'ForOfStatement' || node.left.type !== 'VariableDeclaration' || node.left.declarations.length !== 1 ||
			node.right.type !== 'Identifier' || declaringScope(node.right.name, stack) === null) return;
		const id = node.left.declarations[0].id;
		if ((node.right.name === 'connections' && id.type === 'Identifier' && id.name === GATE_SOCKET_LOOP) ||
			(node.right.name === 'backlogs' && id.type === 'ArrayPattern' && id.elements[0]?.type === 'Identifier' &&
				id.elements[0].name === GATE_SOCKET_LOOP)) socketLoops++;
	});
	if ((bindings.get(GATE_SOCKET_LOOP) ?? 0) !== socketLoops || (bindings.get('param:' + GATE_SOCKET_LOOP) ?? 0) > 0 ||
		(bindings.get('assign:' + GATE_SOCKET_LOOP) ?? 0) > 0) {
		throw new Error('delivery boundary binds socket outside a connection loop');
	}
	const bindingSite = (node, parent) =>
		(isFunctionNode(parent) && parent.params.includes(node)) ||
		(parent?.type === 'AssignmentPattern' && parent.left === node) ||
		(parent?.type === 'Property' && patternProperties.has(parent)) ||
		parent?.type === 'ArrayPattern' ||
		parent?.type === 'VariableDeclarator' ||
		(parent?.type === 'AssignmentExpression' && GATE_STORING_OPERATORS.has(parent.operator) && (parent.left === node ||
			parent.left.type === 'Identifier' || parent.left.type === 'MemberExpression'));
	const ownCall = (node, parent) => parent?.type === 'CallExpression' && parent.arguments.includes(node) &&
		parent.callee.type === 'Identifier' && callables.has(parent.callee.name);
	// An operand a logical, conditional or sequence expression evaluates to:
	// the expression is checked in its place.
	const passesOn = (node, parent) => parent?.type === 'LogicalExpression' ||
		(parent?.type === 'ConditionalExpression' && parent.test !== node) ||
		(parent?.type === 'SequenceExpression' && parent.expressions.at(-1) === node);
	const discarded = (node, parent) => parent?.type === 'ExpressionStatement' ||
		(parent?.type === 'SequenceExpression' && parent.expressions.at(-1) !== node);
	const nullCheck = (parent) => parent?.type === 'BinaryExpression' && (parent.operator === '==' || parent.operator === '!=') &&
		[parent.left, parent.right].some((side) => side.type === 'Literal' && side.raw === 'null');
	// Parsed frame data is bound, compared, handed to a local function or
	// returned by one, counted, and read element by element only to show each
	// element to the policy.
	const checkParsed = (node, parent, stack) => {
		if (bindingSite(node, parent) || passesOn(node, parent) || discarded(node, parent)) return;
		if (parent?.type === 'BinaryExpression' && (parent.operator === '===' || parent.operator === '!==')) return;
		if (nullCheck(parent) || ownCall(node, parent)) return;
		if ((parent?.type === 'ReturnStatement' || (parent?.type === 'ArrowFunctionExpression' && parent.body === node)) &&
			localFunctions.has(stack.at(-1))) return;
		if (parent?.type === 'MemberExpression' && parent.object === node && !parent.computed && parent.property.name === 'length') return;
		const reader = stack.at(-1) === functions.get(GATE_POLICY_CALLER);
		if (reader && parent?.type === 'MemberExpression' && parent.object === node && parent.computed) return;
		if (reader && node.type === 'MemberExpression' && node.computed && parent?.type === 'CallExpression' &&
			parent.callee.type === 'Identifier' && parent.callee.name === GATE_POLICY && parent.arguments[1] === node) return;
		throw new Error('delivery boundary passes parsed frame data to an uncounted consumer');
	};
	replay((node, parent, stack) => {
		if (node.type === 'Identifier' && node.name === 'arguments') {
			throw new Error('delivery boundary reads arguments');
		}
		if (node.type === 'Identifier' && (node.name === 'eval' || node.name === 'Function' ||
			node.name === 'structuredClone' || node.name === 'Reflect' || node.name === 'Proxy')) {
			throw new Error('delivery boundary references a dynamic or copying producer');
		}
		if (node.type === 'NewExpression' && node.callee.type === 'Identifier' &&
			GATE_COPYING_CONSTRUCTORS.has(node.callee.name)) {
			throw new Error('delivery boundary constructs a byte copy');
		}
		if (node.type === 'SpreadElement' || node.type === 'RestElement' || node.type === 'TaggedTemplateExpression') {
			throw new Error('delivery boundary spreads or tags a value');
		}
		if (node.type === 'MemberExpression' && !node.computed && node.property.name === 'buffer') {
			throw new Error('delivery boundary reaches a backing buffer');
		}
		if (node.type === 'MemberExpression' && node.computed) {
			const key = node.property;
			if (!(key.type === 'Identifier' || key.type === 'MemberExpression' || key.type === 'UpdateExpression' ||
				(key.type === 'Literal' && (typeof key.value === 'number' || typeof key.value === 'string')))) {
				throw new Error('delivery boundary computes a property name');
			}
			if ((isHolder(node.object, stack) || isFrame(node.object, stack)) && key.type !== 'Literal' && !isQueueHead(node)) {
				throw new Error('delivery boundary makes a computed read of a frame holder');
			}
		}
		if (node.type === 'Property' && parent?.type === 'ObjectPattern' && node.computed && node.key.type !== 'Literal') {
			throw new Error('delivery boundary computes a property name');
		}
		if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression') {
			const object = node.callee.object;
			const property = memberName(node.callee);
			if (GATE_COPYING_METHODS.has(property) &&
				!(property === 'set' && object.type === 'Identifier' && object.name === 'backlogs')) {
				throw new Error(`delivery boundary invokes ${property}, a copying method`);
			}
			if (object.type === 'Identifier' && object.name === 'Buffer' && property !== 'byteLength') {
				throw new Error('delivery boundary invokes a Buffer producer');
			}
			if (isHolder(object, stack) && (node.callee.computed || !GATE_HOLDER_METHODS.has(property))) {
				throw new Error('delivery boundary calls a method of a frame holder');
			}
		}
		// Stored only in what the module declares.
		if (node.type === 'AssignmentExpression' && (isFrame(node.right, stack) || isHolder(node.right, stack))) {
			let root = node.left;
			while (root.type === 'MemberExpression') root = root.object;
			if (root.type === 'Identifier' ? external(root.name, stack) : node.left.type === 'MemberExpression') {
				throw new Error('delivery boundary stores a frame outside a declared holder');
			}
			// Never on an object the module was handed, but for the parse cache.
			if (node.left.type === 'MemberExpression' && handed(root.name, stack) && !cacheStore(node, stack, GATE_PARSE_CACHE.frame)) {
				throw new Error('delivery boundary stores a frame on an object it was handed');
			}
		}
		// The parse of a frame is stored only in the parse cache.
		if (node.type === 'AssignmentExpression' && isParsed(node.right, stack) &&
			(node.left.type === 'Identifier' ? external(node.left.name, stack) : !cacheStore(node, stack, GATE_PARSE_CACHE.parse))) {
			throw new Error('delivery boundary stores parsed frame data outside the parse cache');
		}
		// Socket parameters, and the module functions handed them.
		if (isFunctionNode(node)) {
			for (const param of node.params) {
				for (const name of gatePatternNames(param)) {
					if (GATE_SOCKET_PARAMETERS.has(name) && (param.type !== 'Identifier' || !socketFunctions.has(node))) {
						throw new Error(`delivery boundary declares a ${name} parameter outside its checked functions`);
					}
				}
			}
		}
		if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && callables.has(node.callee.name)) {
			callables.get(node.callee.name).params.forEach((param, index) => {
				const name = gateParamName(param);
				if (!GATE_SOCKET_PARAMETERS.has(name)) return;
				const argument = node.arguments[index];
				const own = argument?.type === 'Identifier' && declaringScope(argument.name, stack) !== null &&
					(argument.name === name || (name === 'ws' && socketAlias(argument, stack)));
				if (!own) throw new Error(`delivery boundary passes a foreign ${name} to ${node.callee.name}`);
			});
		}
		if (node.type === 'Identifier' && callables.has(node.name) &&
			!(parent?.type === 'CallExpression' && parent.callee === node) &&
			!((parent?.type === 'FunctionDeclaration' || parent?.type === 'VariableDeclarator') && parent.id === node) &&
			!(parent?.type === 'MemberExpression' && parent.property === node && !parent.computed) &&
			!(parent?.type === 'Property' && parent.key === node && !parent.shorthand)) {
			throw new Error(`delivery boundary passes ${node.name} on as a value`);
		}
		if (!GATE_VALUE_NODES.has(node.type)) return;
		if (parent?.type === 'MemberExpression' && parent.property === node && !parent.computed) return;
		if (parent?.type === 'Property' && parent.key === node && !parent.shorthand) return;
		const frame = isFrame(node, stack);
		const holder = !frame && isHolder(node, stack);
		if (!frame && !holder) {
			if (isParsed(node, stack)) checkParsed(node, parent, stack);
			return;
		}
		if (node.type === 'Identifier' && external(node.name, stack)) {
			throw new Error('delivery boundary stores a frame outside a declared holder');
		}
		if (bindingSite(node, parent)) return;
		if (passesOn(node, parent) || discarded(node, parent)) return;
		if (parent?.type === 'BinaryExpression' && (parent.operator === '===' || parent.operator === '!==')) return;
		if (nullCheck(parent)) return;
		if (ownCall(node, parent)) return;
		if (frame) {
			// Reads that copy nothing, the held entry, and the sinks.
			if (parent?.type === 'MemberExpression' && parent.object === node &&
				!parent.computed && (parent.property.name === 'byteLength' || parent.property.name === 'length')) return;
			if (parent?.type === 'UnaryExpression' && parent.operator === 'typeof') return;
			if (parent?.type === 'Property' && entryProperties.has(parent)) return;
			if (parent?.type === 'CallExpression' && parent.arguments.includes(node)) {
				const callee = parent.callee;
				// Reads the length, and the head of a text above the client's limit.
				if (callee.type === 'Identifier' && callee.name === GATE_SIZE_CHECK && parent.arguments[0] === node) return;
				if (callee.type === 'MemberExpression' && !callee.computed && callee.object.type === 'Identifier') {
					const object = callee.object.name;
					const property = callee.property.name;
					const sink = GATE_SINKS.get(object);
					if (sink && property === sink.method) {
						const scope = declaringScope(object, stack);
						if ([...sink.functions].some((name) => functions.get(name) === scope)) return;
						throw new Error('delivery boundary sends a frame outside its sending functions');
					}
					if (object === 'Buffer' && property === 'byteLength') return;
					if (object === 'JSON' && property === 'parse' && parent.start > first.end && parent.end <= describe.end) return;
				}
			}
			throw new Error('delivery boundary passes a frame to an uncounted consumer');
		}
		// A holder: its fields read or written, the queue head, a holder's own
		// methods, a loop over it, the entry it is built in, and the answer of a
		// local function.
		if (parent?.type === 'MemberExpression' && parent.object === node) {
			if (!parent.computed || isQueueHead(parent)) return;
		}
		if (parent?.type === 'MemberExpression' && parent.property === node && parent.computed) return;
		if (parent?.type === 'Property' && entryProperties.has(parent)) return;
		if (parent?.type === 'ForOfStatement' && parent.right === node) return;
		if ((parent?.type === 'ReturnStatement' || (parent?.type === 'ArrowFunctionExpression' && parent.body === node)) &&
			localFunctions.has(stack.at(-1))) return;
		if (parent?.type === 'CallExpression' && parent.arguments.includes(node) &&
			parent.callee.type === 'MemberExpression' && !parent.callee.computed &&
			GATE_HOLDER_STORES.has(parent.callee.property.name) && isHolder(parent.callee.object, stack)) return;
		throw new Error('delivery boundary passes a frame holder to an uncounted consumer');
	});
}


function assertIngressCopyAuthority(source) {
	const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
	const fn = namedFunction(ast, 'dispatchIngressFrame');
	const binaryValues = new Set(['message', 'bytes']);
	const flow = deriveBinaryFlow(fn, binaryValues);
	const binaryCatchClauses = flow.binaryCatchClauses;
	let viewConstructors = 0;
	walkAst(fn, (node) => {
		if (isBinaryRestDestructuring(node, flow, binaryCatchClauses)) {
			throw new Error('dispatchIngressFrame rest-destructures inbound bytes');
		}
		if (taggedTemplateConsumesBinary(node, flow)) {
			throw new Error('dispatchIngressFrame passes inbound bytes to an uncounted tagged-template consumer');
		}
		if (node.type === 'MemberExpression' && memberFunctionSummaryHas(node, flow, flow.copyingGetters)) {
			throw new Error('dispatchIngressFrame invokes a local getter that copies inbound bytes');
		}
		if (node.type === 'Identifier' && node.name === 'arguments') {
			throw new Error('dispatchIngressFrame cannot read binary input through arguments');
		}
		if (node.type === 'MemberExpression' && node.object?.type === 'Identifier' && binaryValues.has(node.object.name)) {
			if (memberName(node) !== 'subarray') {
				throw new Error('dispatchIngressFrame accesses inbound backing storage outside parseBinaryFrame');
			}
		}
		if (node.type === 'SpreadElement' && expressionCarriesBinary(node.argument, flow)) {
			throw new Error('dispatchIngressFrame spreads inbound bytes');
		}
		if (node.type === 'ForOfStatement' && expressionCarriesBinary(node.right, flow)) {
			throw new Error('dispatchIngressFrame iterates inbound bytes outside parseBinaryFrame');
		}
		if (node.type === 'NewExpression') {
			const isView = node.callee.type === 'Identifier' && node.callee.name === 'Uint8Array' &&
				node.arguments.length === 1 && node.arguments[0].type === 'Identifier' && node.arguments[0].name === 'message';
			if (!isView) throw new Error('dispatchIngressFrame contains an unapproved constructor');
			viewConstructors++;
			return;
		}
		if (node.type !== 'CallExpression') return;
		if (containsDynamicProducer(node)) {
			throw new Error('dispatchIngressFrame invokes a dynamic producer outside its copy authority');
		}
		if ((node.callee.type === 'Identifier' && node.callee.name === 'eval') || callCopiesBinary(node, flow)) {
			throw new Error('dispatchIngressFrame invokes an uncounted local binary producer');
		}
		if (node.callee.type === 'Identifier' && node.callee.name === 'parseBinaryFrame' &&
			node.arguments.length === 1 && node.arguments[0].type === 'Identifier' && node.arguments[0].name === 'bytes') return;
		if (isZeroCopyViewCall(node, flow)) return;
		if (node.callee.type === 'MemberExpression') {
			const object = node.callee.object;
			const property = memberName(node.callee);
			if (object?.type === 'Identifier' && object.name === 'map' && property === 'get') return;
			if (object?.type === 'Identifier' && object.name === 'binding' && (property === 'decode' || property === 'route')) return;
		}
		if (node.arguments.some((argument) => expressionCarriesBinary(argument, flow)) ||
			(node.callee.type === 'MemberExpression' && expressionCarriesBinary(node.callee.object, flow))) {
			throw new Error('dispatchIngressFrame passes inbound bytes across an uncounted call boundary');
		}
	});
	if (viewConstructors !== 1) {
		throw new Error(`dispatchIngressFrame must contain one ArrayBuffer view constructor, got ${viewConstructors}`);
	}
}

describe('deterministic HTTP and frame I/O budgets', () => {
	it('writes each transport error response in one cork and one terminal write', () => {
		for (const send of [send400, send413, send500]) {
			const res = countingResponse();
			send(res);
			expect(res.counts).toEqual({
				cork: 1,
				status: 1,
				header: 1,
				write: 0,
				end: 1,
				writable: 0
			});
		}
	});

	it('6x response bytes do not multiply socket writes or cork sessions', () => {
		const measure = (length) => {
			const res = countingResponse();
			expect(writeChunkWithBackpressure(res, Buffer.alloc(length))).toBe(true);
			return res.counts;
		};
		const small = measure(64);
		const large = measure(64 * 6);
		assertScaleInvariant('HTTP socket writes', small.write, large.write);
		assertScaleInvariant('HTTP cork sessions', small.cork, large.cork);
		expect(small.write).toBe(1);
		expect(small.cork).toBe(1);
	});

	it('outbound frame size does not increase allocation/copy count and inbound parse copies zero bytes', () => {
		const small = countedFrame(32);
		const large = countedFrame(32 * 6);
		assertScaleInvariant('outbound frame allocations', small.allocations, large.allocations);
		assertScaleInvariant('outbound frame bulk copies', small.copies, large.copies);
		expect(small).toEqual({ allocations: 1, copies: 1 });
		const genBuilder = (v, id, seq, payload, io) => buildBinaryGenerationFrame(v, id, seq, 17, payload, io);
		const genSmall = countedFrame(32, genBuilder);
		const genLarge = countedFrame(32 * 6, genBuilder);
		assertScaleInvariant('outbound generation frame allocations', genSmall.allocations, genLarge.allocations);
		assertScaleInvariant('outbound generation frame bulk copies', genSmall.copies, genLarge.copies);
		expect(genSmall).toEqual({ allocations: 1, copies: 1 });
		expect(() => assertFrameBuilderAuthority(WIRE_SOURCE, 'buildBinaryGenerationFrame')).not.toThrow();
	});

	it('actual ingress dispatch keeps a zero-copy view for 6x frame bytes', () => {
		const small = countedIngressDispatch(32);
		const large = countedIngressDispatch(32 * 6);
		assertScaleInvariant('ingress decode calls', small.decodes, large.decodes);
		assertScaleInvariant('ingress route calls', small.routes, large.routes);
		expect(small).toEqual({ sliceCopies: 0, decodes: 1, routes: 1 });
		expect(large).toEqual({ sliceCopies: 0, decodes: 1, routes: 1 });
	});

	it('executable local producer probes perform real hidden copies', async () => {
		const bytes = new Uint8Array(64).fill(0x5a);
		const restCopy = executeCatchRestCopy(bytes);
		expect(restCopy).toEqual(Array.from(bytes));
		expect(executeClassCatchRestCopy(bytes)).toEqual(Array.from(bytes));

		const catchClone = executeCatchAliasClone(bytes);
		expect(catchClone).toEqual(bytes);
		expect(catchClone).not.toBe(bytes);
		expect(catchClone.buffer).not.toBe(bytes.buffer);

		const taggedClone = executeTaggedTemplateClone(bytes);
		expect(taggedClone).toEqual(bytes);
		expect(taggedClone).not.toBe(bytes);
		expect(taggedClone.buffer).not.toBe(bytes.buffer);

		for (const hiddenClone of [
			executeCatchDefaultClone(bytes),
			executeLocalThrowClone(bytes),
			executeReturnedTaggedClone(bytes),
			executeGetterTaggedClone(bytes),
			executeGeneratorIterationClone(bytes),
			executeClassGetterClone(bytes),
			executeGeneratorClone(bytes),
			executeDefaultProducerClone(bytes),
			executeNestedGetterClone(bytes),
			executeThunkTaggedClone(bytes),
			await executeAsyncDefaultClone(bytes)
		]) {
			expect(hiddenClone).toEqual(bytes);
			expect(hiddenClone).not.toBe(bytes);
			expect(hiddenClone.buffer).not.toBe(bytes.buffer);
		}
		expect(executeGetterDestructureRestCopy(bytes)).toEqual(Array.from(bytes));
	});

	it('checks the frame consumers and their module bindings', () => {
		// Check every entry with its own roots, traversing shared dependencies once.
		const visited = new Set();
		for (const [name, file] of Object.entries(COPY_AUTHORITY_MODULE_PATHS)) {
			assertModuleBindings(readFileSync(file, 'utf8'), name, { visited });
		}
		expect(() => assertDeliveryGateCopyAuthority(GATE_SOURCE)).not.toThrow();
		expect(() => assertDeliveryGateSingleton(GATE_SINGLETON_SOURCE)).not.toThrow();
		expect(() => assertSendCopyAuthority(FANOUT_SOURCE)).not.toThrow();
		expect(() => assertDefaultFrameIOAuthority(WIRE_SOURCE)).not.toThrow();
		expect(() => assertFrameBuilderAuthority(WIRE_SOURCE)).not.toThrow();
		expect(() => assertParseBinaryFrameAuthority(WIRE_SOURCE)).not.toThrow();
	});

	it('rejects frame helper reassignment and copies in the ByteReader constructor', () => {
		const sendBindingMarker = '/** Encode the one payload reused by a stateless subscriber walk. */';
		const sendBindingMutant = atMarker(FANOUT_SOURCE, sendBindingMarker,
			'const baseSend = send;\n' +
			'send = (...args) => {\n' +
			'\tif (args[2] instanceof Uint8Array) structuredClone(args[2]);\n' +
			'\treturn baseSend(...args);\n' +
			'};\n\n' + sendBindingMarker);
		expect(sendBindingMutant).not.toBe(FANOUT_SOURCE);
		expect(() => assertModuleBindings(sendBindingMutant, 'wire-fanout')).toThrow('fan-out send rebound');

		const activeMarker = 'let activeFrameIO = FRAME_IO;';
		const activeFrameIOMutant = atMarker(WIRE_SOURCE, activeMarker, activeMarker + '\n' +
			'const nativeFrameIO = activeFrameIO;\n' +
			'const delegatedFrameIO = Object.create(nativeFrameIO);\n' +
			"Object.defineProperty(delegatedFrameIO, 'copy', { value(target, source, offset) {\n" +
			'\tstructuredClone(source);\n' +
			'\treturn nativeFrameIO.copy(target, source, offset);\n' +
			'} });\n' +
			'activeFrameIO = delegatedFrameIO;');
		expect(activeFrameIOMutant).not.toBe(WIRE_SOURCE);
		expect(() => assertModuleBindings(activeFrameIOMutant, 'wire')).toThrow('frame I/O rebound');

		const readerMarker = /constructor\(buf\) \{\r?\n\t\tthis\._buf = buf;/;
		for (const copy of ['structuredClone(buf);', 'buf.buffer.slice(0);', 'new Uint8Array(buf);']) {
			const readerMutant = atMarker(WIRE_SOURCE, readerMarker,
				'constructor(buf) {\n\t\t' + copy + '\n\t\tthis._buf = buf;');
			expect(() => assertParseBinaryFrameAuthority(readerMutant), copy).toThrow('ByteReader constructor');
		}

		const source = new Uint8Array(64).fill(0x6a);
		// Without WIRE_FLAG_NO_SEQ the zero seq is written out: 4 header bytes + 64.
		const frame = buildBinaryFrame(3, 1, 0, source);
		expect(frame.byteLength).toBe(68);
		expect(executeDelegatedSendClones(new Array(6).fill(frame)))
			.toEqual({ copies: 6, bytes: 408, writes: 6 });

		const delegatedIOProof = executeDelegatedDefaultFrameIOClone(source);
		expect(delegatedIOProof.counts).toEqual({ copies: 1, bytes: 64 });
		expect(delegatedIOProof.frame).toEqual(frame);

		const readerProof = executeDiscardedByteReaderClone(frame);
		expect(readerProof.counts).toEqual({ copies: 1, bytes: 68 });
		expect(readerProof.hidden).toEqual(frame);
		expect(readerProof.hidden.buffer).not.toBe(frame.buffer);
		expect(readerProof.parsed.payload.buffer).toBe(frame.buffer);
		expect(readerProof.parsed.payload).toEqual(source);
	});

	it('allows unrelated edits while rejecting prototype writes in active helpers', () => {
		const unrelated = WIRE_SOURCE + '\nexport const message = "updated";\n';
		expect(() => assertModuleBindings(unrelated, 'wire')).not.toThrow();
		for (const body of [
			'Uint8Array.prototype.set = copy;',
			'Object.defineProperty(Uint8Array.prototype, "set", { value: copy });',
			'ArrayBuffer["prototype"].slice = copy;'
		]) {
			const source = WIRE_SOURCE + '\nfunction install(copy) { ' + body + ' }\n';
			expect(() => assertModuleBindings(source, 'wire')).not.toThrow();
			expect(() => assertModuleBindings(source + 'install(fn);', 'wire')).toThrow('byte prototype mutation');
		}
	});

	it('rejects byte prototype writes in an exported function', async () => {
		const marker = 'export function allocWireId(ud, slotKey, topic) {';
		const mutant = atMarker(WIRE_SOURCE, marker, marker + '\n' +
			'\tconst nativeSet = Uint8Array.prototype.set;\n' +
			'\tUint8Array.prototype.set = function(source, offset) {\n' +
			'\t\tglobalThis.__ioBudgetHiddenCopies.push(structuredClone(source));\n' +
			'\t\treturn nativeSet.call(this, source, offset);\n' +
			'\t};');
		expect(mutant).not.toBe(WIRE_SOURCE);
		expect(() => assertModuleBindings(mutant, 'wire')).toThrow('byte prototype mutation');

		const source = new Uint8Array(64).fill(0x6a);
		const proof = await executeExportedPrototypeSetMutation(mutant, source);
		expect(proof.clones).toHaveLength(1);
		expect(proof.clones[0]).toHaveLength(64);
		expect(proof.clones[0]).toEqual(source);
		expect(proof.clones[0].buffer).not.toBe(source.buffer);
		expect(proof.frame).toHaveLength(68);
		expect(proof.parsed?.payload).toEqual(source);
		expect(proof.parsed?.payload.buffer).toBe(proof.frame.buffer);
	});

	// This test repeatedly parses all three transitive module graphs.
	it('rejects byte prototype writes in transitive local dependencies', () => {
		const utilsPath = path.join(ROOT, 'src/runtime/utils.js');
		const mutation =
			'const dependencyNativeSet = Uint8Array.prototype.set;\n' +
			'Uint8Array.prototype.set = function(source, offset) {\n' +
			'\tglobalThis.__ioBudgetModuleCopies.push(structuredClone(source));\n' +
			'\treturn dependencyNativeSet.call(this, source, offset);\n' +
			'};';
		const utilsMutant = `${UTILS_SOURCE}\n${mutation}\n`;
		const sourceOverrides = new Map([[utilsPath, utilsMutant]]);
		for (const [source, name] of [
			[FANOUT_SOURCE, 'wire-fanout'],
			[INGRESS_SOURCE, 'ingress'],
			[PLATFORM_SOURCE, 'platform']
		]) {
			expect(() => assertModuleBindings(source, name, { sourceOverrides }), name).toThrow('byte prototype mutation');
		}
		const nestedPath = path.join(ROOT, 'src/runtime/utils/ws-symbols.js');
		const nestedMutant = `${readFileSync(nestedPath, 'utf8')}\n${mutation}\n`;
		const nestedOverrides = new Map([[nestedPath, nestedMutant]]);
		expect(() => assertModuleBindings(FANOUT_SOURCE, 'wire-fanout', { sourceOverrides: nestedOverrides }))
			.toThrow('byte prototype mutation');

		const source = new Uint8Array(64).fill(0x6a);
		const proof = executeModulePrototypeSetMutation(source, mutation);
		expect(proof.clones).toHaveLength(1);
		expect(proof.clones[0]).toHaveLength(64);
		expect(proof.clones[0]).toEqual(source);
		expect(proof.clones[0].buffer).not.toBe(source.buffer);
		expect(proof.frame).toHaveLength(68);
		expect(proof.parsed?.payload).toEqual(source);
		expect(proof.parsed?.payload.buffer).toBe(proof.frame.buffer);
	}, 15_000);

	it('rejects byte prototype writes outside publishWire', () => {
		const marker = "} from './wire-fanout.js';";
		const mutation =
			'const nativeSet = Uint8Array.prototype.set;\n' +
			'Uint8Array.prototype.set = function(source, offset) {\n' +
			'\tglobalThis.__ioBudgetModuleCopies.push(structuredClone(source));\n' +
			'\treturn nativeSet.call(this, source, offset);\n' +
			'};';
		const mutant = atMarker(PLATFORM_SOURCE, marker, `${marker}\n${mutation}`);
		expect(mutant).not.toBe(PLATFORM_SOURCE);
		expect(() => assertModuleBindings(mutant, 'platform')).toThrow('byte prototype mutation');

		const source = new Uint8Array(64).fill(0x6a);
		const proof = executeModulePrototypeSetMutation(source);
		expect(proof.clones).toHaveLength(1);
		expect(proof.clones[0]).toHaveLength(64);
		expect(proof.clones[0]).toEqual(source);
		expect(proof.clones[0].buffer).not.toBe(source.buffer);
		expect(proof.frame).toHaveLength(68);
		expect(proof.parsed?.payload).toEqual(source);
		expect(proof.parsed?.payload.buffer).toBe(proof.frame.buffer);
	});

	it('rejects byte prototype writes outside ingress dispatch', () => {
		const marker = "} from '../utils.js';";
		const mutation =
			'const nativeSubarray = Uint8Array.prototype.subarray;\n' +
			'Uint8Array.prototype.subarray = function(start, end) {\n' +
			'\tglobalThis.__ioBudgetIngressModuleCopies.push(structuredClone(new DataView(this.buffer, this.byteOffset, this.byteLength)));\n' +
			'\treturn nativeSubarray.call(this, start, end);\n' +
			'};';
		const mutant = atMarker(INGRESS_SOURCE, marker, `${marker}\n${mutation}`);
		expect(mutant).not.toBe(INGRESS_SOURCE);
		expect(() => assertModuleBindings(mutant, 'ingress')).toThrow('byte prototype mutation');

		const source = new Uint8Array(64).fill(0x6a);
		const frame = buildBinaryFrame(3, 300, 0, source);
		const proof = executeIngressModulePrototypeSubarrayMutation(frame);
		expect(proof.clones).toHaveLength(1);
		expect(proof.clones[0].byteLength).toBe(frame.byteLength);
		expect(proof.clones[0].buffer).not.toBe(frame.buffer);
		expect(proof.decodedPayload).toEqual(source);
		expect(proof.decodedPayload?.buffer).toBe(frame.buffer);
	});

	it('forbids dynamic string invocation from the included module graph', () => {
		for (const [label, declaration] of [
			['eval', "export function invokeHiddenCopy() { return eval('dormantUnreferencedCopy()'); }"],
			['Function', "export function invokeHiddenCopy() { return Function('return dormantUnreferencedCopy()')(); }"],
			['global eval', "export function invokeHiddenCopy() { return globalThis['eval']('dormantUnreferencedCopy()'); }"],
			['computed global eval', "export function invokeHiddenCopy() { return globalThis['ev' + 'al']('dormantUnreferencedCopy()'); }"],
			['computed global Function', "export function invokeHiddenCopy() { return globalThis['Fun' + 'ction']('return dormantUnreferencedCopy()')(); }"],
			['unresolved global member', "export function invokeHiddenCopy(key) { return globalThis[key]('dormantUnreferencedCopy()'); }"]
		]) {
			const mutant = WIRE_SOURCE +
				'\nfunction dormantUnreferencedCopy() { return 1; }\n' + declaration + '\n';
			expect(() => assertModuleBindings(mutant, 'wire'), label)
				.toThrow('wire module copy authority forbids dynamic string invocation');
		}
	});

	it('rejects eval and built-in prototype delegation at module evaluation', () => {
		const sendMarker = 'const SEND_THROWN = 3;';
		const evalSendMutant = atMarker(FANOUT_SOURCE, sendMarker, sendMarker + '\n' +
			`eval('send = ((baseSend) => (io, ws, value, binary) => { if (value instanceof Uint8Array) structuredClone(value); return baseSend(io, ws, value, binary); })(send)');`);
		expect(evalSendMutant).not.toBe(FANOUT_SOURCE);
		expect(() => assertModuleBindings(evalSendMutant, 'wire-fanout'))
			.toThrow('wire-fanout module copy authority forbids dynamic string invocation');

		const activeMarker = 'let activeFrameIO = FRAME_IO;';
		const setMutant = atMarker(WIRE_SOURCE, activeMarker, activeMarker + '\n' +
			'Uint8Array.prototype.set = ((baseSet) => function(source, offset) { structuredClone(source); return baseSet.call(this, source, offset); })(Uint8Array.prototype.set);');
		expect(setMutant).not.toBe(WIRE_SOURCE);
		expect(() => assertModuleBindings(setMutant, 'wire'))
			.toThrow('byte prototype mutation');

		const subarrayMutant = atMarker(WIRE_SOURCE, activeMarker, activeMarker + '\n' +
			'Uint8Array.prototype.subarray = ((baseSubarray) => function(start, end) { structuredClone(new DataView(this.buffer, this.byteOffset, this.byteLength)); return baseSubarray.call(this, start, end); })(Uint8Array.prototype.subarray);');
		expect(subarrayMutant).not.toBe(WIRE_SOURCE);
		expect(() => assertModuleBindings(subarrayMutant, 'wire'))
			.toThrow('byte prototype mutation');

		const source = new Uint8Array(64).fill(0x6a);
		const frame = buildBinaryFrame(3, 1, 0, source);
		expect(executeEvalSendRebindClones(new Array(6).fill(frame)))
			.toEqual({ copies: 6, bytes: 408, writes: 6 });

		const setProof = executePrototypeSetDelegation(source);
		expect(setProof.counts).toEqual({ copies: 1, bytes: 64 });
		expect(setProof.frame).toEqual(frame);

		const ingressProof = executePrototypeSubarrayDataViewDelegation(frame);
		expect(ingressProof.counts).toEqual({ copies: 1, bytes: 68 });
		expect(ingressProof.clones).toHaveLength(1);
		expect(Object.prototype.toString.call(ingressProof.clones[0])).toBe('[object DataView]');
		expect(ingressProof.clones[0].byteLength).toBe(68);
		expect(ingressProof.clones[0].buffer).not.toBe(frame.buffer);
		expect(ingressProof.parsed.payload.buffer).toBe(frame.buffer);
		expect(ingressProof.parsed.payload).toEqual(source);
	});

	it('rejects discarded copies in send, default frame I/O, and parsing', () => {
		const sendMarker = 'function send(io, ws, value, binary, cache = io.cache) {\n';
		const sendMutant = atMarker(FANOUT_SOURCE, sendMarker,
			sendMarker + '\tif (value instanceof Uint8Array) structuredClone(value);\n');
		expect(sendMutant).not.toBe(FANOUT_SOURCE);
		expect(() => assertSendCopyAuthority(sendMutant))
			.toThrow('wire-fanout send passes outbound bytes across an uncounted call boundary');

		const copyMarker = 'copy: (target, source, offset) => target.set(source, offset)';
		const copyMutant = atMarker(WIRE_SOURCE, copyMarker,
			'copy: (target, source, offset) => { structuredClone(source); target.set(source, offset); }');
		expect(copyMutant).not.toBe(WIRE_SOURCE);
		expect(() => assertDefaultFrameIOAuthority(copyMutant))
			.toThrow('default frame copy passes bytes across an uncounted call boundary');

		const parseMarker = 'export function parseBinaryFrame(bytes) {';
		const parseMutant = atMarker(WIRE_SOURCE, parseMarker,
			parseMarker + '\n\tstructuredClone(bytes);');
		expect(parseMutant).not.toBe(WIRE_SOURCE);
		expect(() => assertParseBinaryFrameAuthority(parseMutant))
			.toThrow('binary frame parser passes bytes across an uncounted call boundary');

		const source = new Uint8Array(64).fill(0x6a);
		const sendProof = executeDiscardedSendClones(new Array(6).fill(source));
		expect(sendProof.counts).toEqual({ copies: 6, bytes: 384 });
		expect(new Set(sendProof.clones.map((clone) => clone.buffer)).size).toBe(6);
		for (const clone of sendProof.clones) {
			expect(clone).toEqual(source);
			expect(clone.buffer).not.toBe(source.buffer);
		}

		const copyProof = executeDiscardedDefaultCopyClone(source);
		expect(copyProof.counts).toEqual({ copies: 1, bytes: 64 });
		expect(copyProof.hidden).toEqual(source);
		expect(copyProof.hidden.buffer).not.toBe(source.buffer);
		expect(copyProof.target).toEqual(source);

		const frame = buildBinaryFrame(3, 1, 0, source);
		expect(frame.byteLength).toBe(68);
		const parseProof = executeDiscardedParseClone(frame);
		expect(parseProof.counts).toEqual({ copies: 1, bytes: 68 });
		expect(parseProof.hidden).toEqual(frame);
		expect(parseProof.hidden.buffer).not.toBe(frame.buffer);
		expect(parseProof.parsed?.payload.buffer).toBe(frame.buffer);
	});

	it('permits scalar work and zero-copy views at the helper boundaries', () => {
		const unrelatedWireClean = WIRE_SOURCE +
			'\nfunction dormantScalarWork() { const scalar = 1; return structuredClone(scalar); }\n';
		expect(() => assertModuleBindings(unrelatedWireClean, 'wire')).not.toThrow();

		const sendMarker = 'function send(io, ws, value, binary, cache = io.cache) {\n';
		const sendClean = atMarker(FANOUT_SOURCE, sendMarker, sendMarker +
			'\t{ const scalar = 1; structuredClone(scalar); }\n' +
			'\tconst outboundView = value instanceof Uint8Array ? value.subarray(0).subarray(0) : value; void outboundView;\n');
		expect(() => assertSendCopyAuthority(sendClean)).not.toThrow();

		const copyMarker = 'copy: (target, source, offset) => target.set(source, offset)';
		const copyClean = atMarker(WIRE_SOURCE, copyMarker,
			'copy: (target, source, offset) => { { const scalar = 1; structuredClone(scalar); } ' +
			'const sourceView = source.subarray(0).subarray(0); void sourceView; target.set(source, offset); }');
		expect(() => assertDefaultFrameIOAuthority(copyClean)).not.toThrow();

		const parseMarker = 'export function parseBinaryFrame(bytes) {';
		const parseClean = atMarker(WIRE_SOURCE, parseMarker, parseMarker +
			'\n\t{ const scalar = 1; structuredClone(scalar); }\n' +
			'\tconst wholeFrameView = bytes.subarray(0).subarray(0); void wholeFrameView;\n');
		expect(() => assertParseBinaryFrameAuthority(parseClean)).not.toThrow();
	});

	it('structurally permits only the counted frame allocation and payload copy', () => {
		expect(() => assertFrameBuilderAuthority(WIRE_SOURCE)).not.toThrow();
		const marker = '\tconst headerLength = 2 + lengthOfVarint(topicId) + (noSeq ? 0 : lengthOfVarint(seq));';
		for (const bypass of [
			'payload.slice();',
			'payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength);',
			'new DataView(payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength));',
			'new Uint8Array(payload);',
			'Uint8Array.from(payload);',
			'Buffer.from(payload);',
			'Array.from(payload);',
			'structuredClone(payload);',
			'for (let i = 0; i < payload.length; i++) frame[i] = payload[i];'
		]) {
			const mutant = atMarker(WIRE_SOURCE, marker, `\t${bypass}\n${marker}`);
			expect(mutant).not.toBe(WIRE_SOURCE);
			expect(() => assertFrameBuilderAuthority(mutant), bypass).toThrow();
		}
	});

	it('admits the delivery boundary as a consumer only while it copies no frame', () => {
		expect(() => assertDeliveryGateCopyAuthority(GATE_SOURCE)).not.toThrow();
		const marker = '\t\tconst parsed = !binary && kind === APPLICATION;';
		expect(GATE_SOURCE).toContain(marker);
		const inject = (line) => {
			const altered = atMarker(GATE_SOURCE, marker, `\t\t${line}\n${marker}`);
			expect(altered).not.toBe(GATE_SOURCE);
			return altered;
		};
		for (const bypass of [
			'payload = payload.slice();',
			'const copy = new Uint8Array(payload);',
			'const copy = Uint8Array.from(payload);',
			'const copy = Buffer.from(payload);',
			'const copy = structuredClone(payload);',
			'const view = payload.buffer;',
			'const copy = [...payload];',
			'stash(payload);',
			'const alias = payload; stash(alias);',
			'retained.set(payload, true);'
		]) {
			expect(() => assertDeliveryGateCopyAuthority(inject(bypass)), bypass).toThrow();
		}
		// Each ban list on its own, on values that are not frames at all.
		for (const [bypass, message] of [
			['const probe = new ArrayBuffer(8);', 'constructs a byte copy'],
			['const probe = topic.slice();', 'copying method'],
			['const probe = topic.buffer;', 'backing buffer'],
			['const probe = [...topic];', 'spreads']
		]) {
			expect(() => assertDeliveryGateCopyAuthority(inject(bypass)), bypass).toThrow(message);
		}
		// The frame is followed through renames, not by its name.
		const entryLine = '\t\t\tconst entry = queue[backlog.head];\n';
		const sendHead = 'send(ws, payload, binary = false, compress = false, topic = null, cache = null, receipt = null) {\n' +
			'\t\t\tcheckSize(payload, topic);\n' +
			'\t\t\tif (authorize === null) return ws.send(payload, binary, compressFrame(compress, payload, binary));';
		expect(GATE_SOURCE).toContain(entryLine);
		expect(GATE_SOURCE).toContain(sendHead);
		for (const renamed of [
			GATE_SOURCE.replace(entryLine, entryLine + '\t\t\tconst { payload: frameRef } = entry; stash(frameRef);\n'),
			GATE_SOURCE.replace('function describe(payload, binary, topic) {', 'function describe(text, binary, topic) {')
				.replace('const value = JSON.parse(payload);', 'const value = JSON.parse(text); stash(text);'),
			GATE_SOURCE.replace(sendHead, sendHead.replaceAll('payload', 'frame') + '\n\t\t\tstash(frame);')
		]) {
			expect(renamed).not.toBe(GATE_SOURCE);
			expect(() => assertDeliveryGateCopyAuthority(renamed)).toThrow('uncounted consumer');
		}
		// Every other way out of the tracker, each refused by the rule named.
		const holdHead = '\tfunction hold(backlog, entry) {\n';
		const admitHead = '\tfunction admit(ws, kind, payload, binary, compress, topic, cache, receipt) {\n';
		const decideLine = '\t\t\t\tconst verdict = decideFrame(ws, payload, binary, topic, cache);\n';
		for (const [anchor, line, message] of [
			[sendHead, 'stash(arguments[1]);', 'reads arguments'],
			[entryLine, "stash(entry['payload']);", 'uncounted consumer'],
			[entryLine, "stash(entry['pay' + 'load']);", 'computes a property name'],
			[marker, 'stash({ payload });', 'uncounted consumer'],
			[marker, 'emitOperationalEvent({ attributes: { frame: payload } });', 'uncounted consumer'],
			[marker, 'const wrapped = [payload]; stash(wrapped);', 'uncounted consumer'],
			[holdHead, 'const [{ payload: nested }] = backlog.queue; stash(nested);', 'uncounted consumer'],
			[holdHead, 'const { queue: [{ payload: deep }] } = backlog; stash(deep);', 'uncounted consumer'],
			[entryLine, 'const peek = ({ payload: inner }) => stash(inner); peek(entry);', 'uncounted consumer'],
			[admitHead, 'function hold(frame) { stash(frame); }', 'declares two functions named hold'],
			[marker, 'const probe = Buffer.isBuffer(topic);', 'Buffer producer'],
			[marker, 'const probe = Reflect.ownKeys(topic);', 'dynamic or copying producer'],
			// The objects holding a frame are followed as well.
			[entryLine, 'stash(entry);', 'frame holder to an uncounted consumer'],
			[holdHead, 'stash(backlog.queue);', 'frame holder to an uncounted consumer'],
			[holdHead, 'emitOperationalEvent({ attributes: { entry } });', 'frame holder to an uncounted consumer'],
			[entryLine, "const k = 'payload'; stash(entry[k]);", 'computed read of a frame holder'],
			// So is an object a frame is assigned onto, the parse cache, and
			// everything containing a holder, through aliases and calls.
			[marker, 'const box = {}; box.p = payload; onDrop(ws, box);', 'frame holder to an uncounted consumer'],
			[marker, 'const box = {}; const alias = box; alias.p = payload; onDrop(ws, box);', 'frame holder to an uncounted consumer'],
			[entryLine, 'emitOperationalEvent({ attributes: { c: entry.cache } });', 'frame holder to an uncounted consumer'],
			[decideLine, 'onDrop(ws, cache);', 'frame holder to an uncounted consumer'],
			[holdHead, 'stash(backlog);', 'frame holder to an uncounted consumer'],
			[holdHead, 'stash(backlogs);', 'frame holder to an uncounted consumer'],
			[holdHead, 'const [first] = backlog.queue; stash(first);', 'frame holder to an uncounted consumer'],
			[holdHead, 'const peek = ([first]) => stash(first); peek(backlog.queue);', 'frame holder to an uncounted consumer'],
			[holdHead, 'for (const held of backlog.queue) stash(held);', 'frame holder to an uncounted consumer'],
			[holdHead, 'backlog.queue.forEach(stash);', 'method of a frame holder'],
			[entryLine, "const k = 'payload'; const { [k]: x } = entry; stash(x);", 'computes a property name'],
			// A frame is stored only in what the module declares.
			[marker, 'globalThis.leak = payload;', 'outside a declared holder'],
			[marker, 'const g = globalThis; g.leak = payload;', 'outside a declared holder'],
			[marker, 'WS_PLATFORM.x = payload;', 'outside a declared holder'],
			// The parse of a frame stays with the policy and the parse cache.
			[entryLine, 'emitOperationalEvent({ attributes: { m: entry.cache.messages } });', 'parsed frame data to an uncounted consumer'],
			[entryLine, 'const copy = JSON.stringify(entry.cache.messages);', 'parsed frame data to an uncounted consumer'],
			// A frame is stored unchanged, and an assignment is checked where its value goes.
			[marker, "let text = ''; text += payload;", 'frame to an uncounted consumer'],
			[marker, "payload += '';", 'frame to an uncounted consumer'],
			[marker, 'let alias; stash(alias = payload);', 'frame to an uncounted consumer'],
			// Sinks are trusted only as the bindings the module declares for them.
			[marker, 'const ws = { send: stash }; ws.send(payload);', 'rebinds ws'],
			[admitHead, 'const forget = stash; forget(ws, payload);', 'rebinds forget'],
			// And only on the socket a sending function was handed.
			[marker, 'function forward(ws, frame) { return ws.send(frame); } forward({ send: onDrop }, payload);',
				'outside its sending functions'],
			[entryLine, 'ws.send(entry.payload);', 'outside its sending functions'],
			[marker, 'policySocket = { send: onDrop };', 'foreign ws to fail'],
			[marker, 'admit({ send: onDrop }, CONTROL, payload, false, false, null, null, null);', 'foreign ws to admit'],
			[marker, 'admit(ws, CONTROL, payload, false, false, null, null, null);', 'foreign ws to admit'],
			[marker, 'walk([{ isSubscribed: () => true, send: onDrop }], topic, payload, binary, false, topic);',
				'foreign connections to walk'],
			[marker, 'const relay = (ws) => admit(ws, CONTROL, payload, false, false, null, null, null); [{ send: onDrop }].forEach(relay);',
				'passes relay on as a value'],
			[marker, '[{ send: onDrop }].forEach((ws) => admit(ws, CONTROL, payload, false, false, null, null, null));',
				'ws parameter outside its checked functions'],
			[marker, 'const relay = { go(ws) { admit(ws, CONTROL, payload, false, false, null, null, null); } }; relay.go({ send: onDrop });',
				'ws parameter outside its checked functions'],
			[marker, 'const socket = { send: onDrop }; admit(socket, CONTROL, payload, false, false, null, null, null);',
				'binds socket outside a connection loop'],
			[marker, 'for (const socket of connections) transmit(socket, payload, false, false, null);',
				'binds socket outside a connection loop']
		]) {
			expect(GATE_SOURCE).toContain(anchor);
			const at = anchor === sendHead ? sendHead + '\n\t\t\t' + line : anchor === marker ? '\t\t' + line + '\n' + marker : anchor + '\t\t\t' + line + '\n';
			const altered = GATE_SOURCE.replace(anchor, at);
			expect(altered).not.toBe(GATE_SOURCE);
			expect(() => assertDeliveryGateCopyAuthority(altered), line).toThrow(message);
		}
		// A parameter default binds neither a holder nor a socket to anything else.
		for (const [from, to, message] of [
			['topic = null, cache = null, receipt = null) {', 'topic = null, cache = globalThis, receipt = null) {', 'outside a declared holder'],
			['control(ws, payload, compress = false, receipt = null, binary = false) {', 'control(ws = { send: onDrop }, payload, compress = false, receipt = null, binary = false) {',
				'ws parameter outside its checked functions']
		]) {
			const defaulted = GATE_SOURCE.replace(from, to);
			expect(defaulted).not.toBe(GATE_SOURCE);
			expect(() => assertDeliveryGateCopyAuthority(defaulted), to).toThrow(message);
		}
		// A frame is stored on no object the module was handed but the parse
		// cache, the parse only in that cache, and a frame is parsed once.
		const receiptLine = 'receipt.status = status;';
		for (const [from, to, message] of [
			[receiptLine, receiptLine + ' receipt.frame = payload;', 'stores a frame on an object it was handed'],
			[receiptLine, receiptLine + ' const record = receipt; record.frame = payload;',
				'stores a frame on an object it was handed'],
			['\t\tlet messages;\n', '\t\tlet messages;\n\t\tmessages = messagesOf(payload, binary, topic, cache); const box = {}; box.m = messages;\n',
				'stores parsed frame data outside the parse cache'],
			['const value = JSON.parse(payload);', 'const value = JSON.parse(payload); const again = JSON.parse(payload);',
				'parses a frame more than once']
		]) {
			expect(GATE_SOURCE).toContain(from);
			const rewritten = GATE_SOURCE.replace(from, to);
			expect(rewritten).not.toBe(GATE_SOURCE);
			expect(() => assertDeliveryGateCopyAuthority(rewritten), to).toThrow(message);
		}
		// A text parse ahead of the binary branch would coerce a frame to a string.
		const parseFirst = GATE_SOURCE.replace('function describe(payload, binary, topic) {\n',
			'function describe(payload, binary, topic) {\n\tJSON.parse(payload);\n');
		expect(parseFirst).not.toBe(GATE_SOURCE);
		expect(() => assertDeliveryGateCopyAuthority(parseFirst)).toThrow('binary branch');

		// The consumers trust the boundary only under its imported name.
		const fanoutImport = "import { deliveryAuthorization, canCorkPreparedBatch, sendBorrowedFrame } from './delivery-authorization.js';";
		const importLine = "import { deliveryAuthorization, canCorkPreparedBatch, sendBorrowedFrame } from './delivery-authorization.js';";
		expect(PLATFORM_SOURCE).toContain(importLine);
		expect(FANOUT_SOURCE).toContain(fanoutImport);
		const method = '\tpublishWire(topic, event, data, wire, options, relayToken, relaySeq) {';
		for (const altered of [
			PLATFORM_SOURCE.replace(importLine, "import { deliveryAuthorization } from './elsewhere.js';"),
			PLATFORM_SOURCE.replace(importLine, "import { other as deliveryAuthorization } from './delivery-authorization.js';"),
			PLATFORM_SOURCE.replace(method, method + '\n const sendBorrowedFrame = (ws, f) => f.slice();'),
			PLATFORM_SOURCE.replace(importLine, "import { deliveryAuthorization } from './delivery-authorization.js';"),
			PLATFORM_SOURCE.replace(method, method + '\n const deliveryAuthorization = { send: (ws, f) => f.slice() };')
		]) {
			expect(altered).not.toBe(PLATFORM_SOURCE);
			expect(() => assertFanoutCopyAuthority(altered, 'publishWire')).toThrow('uncounted consumer');
		}
		const alteredSend = FANOUT_SOURCE.replace(fanoutImport, "import { deliveryAuthorization } from './elsewhere.js';");
		expect(() => assertSendCopyAuthority(alteredSend)).toThrow('uncounted call boundary');
		const otherGate = PLATFORM_SOURCE.replace(
			'deliveryAuthorization.send(ws, frame, true, compress, topic); } catch { counters.closedWsAborts++; }',
			'deliveryAuthorization.stash(ws, frame, true, compress, topic); } catch { counters.closedWsAborts++; }');
		expect(otherGate).not.toBe(PLATFORM_SOURCE);
		expect(() => assertFanoutCopyAuthority(otherGate, 'publishWire')).toThrow('uncounted consumer');
		expect(() => assertDeliveryGateSingleton(GATE_SINGLETON_SOURCE.replace(
			'export const deliveryAuthorization = createDeliveryAuthorization(',
			'export const deliveryAuthorization = wrap(')))
			.toThrow('checked factory');
	}, 20_000);

	it('hands the transport the frame it was given, inline and after a held decision', async () => {
		let copies = 0;
		class CountedFrame extends Uint8Array {
			slice(start, end) { copies++; return super.slice(start, end); }
			subarray(start, end) { copies++; return super.subarray(start, end); }
		}
		const frame = new CountedFrame(buildBinaryFrame(1, 9, 0, new Uint8Array(64).fill(7)));
		for (const policy of [() => true, async () => true]) {
			const gate = createDeliveryAuthorization();
			gate.configure(policy);
			const sent = [];
			const ws = { send(value) { sent.push(value); return 1; }, getBufferedAmount: () => 0, end() {} };
			gate.send(ws, frame, true, false, 'io-budget:fanout');
			for (let i = 0; i < 10; i++) await Promise.resolve();
			expect(sent).toHaveLength(1);
			expect(sent[0]).toBe(frame);
		}
		expect(copies).toBe(0);
	});

	it('permits only the imported native Uint8Array brand predicate', () => {
		expect(() => assertFanoutCopyAuthority(PLATFORM_SOURCE, 'publishWire')).not.toThrow();
		const imported = "import { isUint8Array } from 'node:util/types';";
		const method = '\tpublishWire(topic, event, data, wire, options, relayToken, relaySeq) {';
		for (const mutant of [
			PLATFORM_SOURCE.replace(imported, "import { isUint8Array } from './custom-brand.js';"),
			PLATFORM_SOURCE.replace(imported, "import { isInt8Array as isUint8Array } from 'node:util/types';"),
			PLATFORM_SOURCE.replace(imported, '// ' + imported),
			PLATFORM_SOURCE.replace(method, method + '\n const isUint8Array = customPredicate;'),
			PLATFORM_SOURCE.replace(method, method + '\n const { isUint8Array } = customPredicates;'),
			PLATFORM_SOURCE.replace(method, method.replace('relaySeq)', 'relaySeq, isUint8Array)'))
		]) {
			expect(mutant).not.toBe(PLATFORM_SOURCE);
			expect(() => assertFanoutCopyAuthority(mutant, 'publishWire')).toThrow('uncounted consumer');
		}
	});

	const publishPayloadMarker = '\t\tconst payload = !statelessEncodes ? null : isRelay ? relayStatelessWirePayload(wire, event, data, topic) : prepared !== null && prepared.encoded ? prepared.payload : encodeStatelessWirePayload(wire, event, data);';

	it('forbids direct backing-buffer copies before stateless fan-out', () => {
		expect(() => assertFanoutCopyAuthority(PLATFORM_SOURCE, 'publishWire')).not.toThrow();
		const decoy = `${PLATFORM_SOURCE}\nconst copyAuthorityDecoy = { publishWire() { return false; } };\n`;
		expect(() => assertFanoutCopyAuthority(decoy, 'publishWire'))
			.toThrow('I/O budget authority expected one publishWire, found 2');
		for (const bypass of [
			'payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength);',
			'new DataView(payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength));',
			'new Uint8Array(payload);',
			'Uint8Array.from(payload);',
			'Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);',
			'structuredClone(payload);',
			'const payloadCopy = payload; payloadCopy.slice();',
			'let copiedPayload; copiedPayload = payload; structuredClone(copiedPayload);',
			'const payloadBox = { value: payload }; structuredClone(payloadBox.value);',
			'const payloadBox = {}; payloadBox.value = payload; const { value: alias } = payloadBox; structuredClone(alias);',
			'let payloadBox = {}; payloadBox.value = payload; structuredClone(payloadBox.value);',
			'const [copiedPayload] = [payload]; structuredClone(copiedPayload);',
			'try { throw payload; } catch ([...copiedPayload]) {}',
			'try { throw payload; } catch (alias) { structuredClone(alias); }',
			'try { throw { value: payload }; } catch ({ value: alias }) { structuredClone(alias); }',
			'try { try { throw payload; } catch (alias) { throw alias; } } catch ([...copiedPayload]) {}',
			'try { throw {}; } catch ({ missing: alias = payload }) { structuredClone(alias); }',
		]) {
			const mutant = atMarker((EXTERNAL_CLONE_TAG + EXTERNAL_THUNK_CLONE_TAG + PLATFORM_SOURCE), publishPayloadMarker, `${publishPayloadMarker}\n\t\t${bypass}`);
			expect(mutant).not.toBe(PLATFORM_SOURCE);
			expect(() => assertFanoutCopyAuthority(mutant, 'publishWire'), bypass).toThrow();
		}
	});

	it('tracks aliases that can copy the payload before stateless fan-out', () => {
		for (const bypass of [
			'function throwPayload() { throw payload; } try { throwPayload(); } catch (alias) { structuredClone(alias); }',
			'function getPayload() { return payload; } hiddenByteCloneTag`${getPayload()}`;',
			'const box = { get value() { return payload; } }; hiddenByteCloneTag`${box.value}`;',
			'class ByteBox { static get value() { return payload; } } try { throw ByteBox.value; } catch ([...copy]) {}',
			'class ByteBox { static get value() { return payload; } } structuredClone(ByteBox.value);',
			'function* payloads() { yield payload; } structuredClone(payloads().next().value);',
			'function getPayload(value = payload) { return value; } structuredClone(getPayload());',
			'const box = { nested: { get value() { return payload; } } }; structuredClone(box.nested.value);',
			'hiddenThunkCloneTag`${() => payload}`;',
			'async function clonePayload(value = payload) { return structuredClone(value); } clonePayload();',
			'function* payloads() { yield payload; } for (const hidden of payloads()) structuredClone(hidden);',
			'class ByteBox { clone() { return structuredClone(payload); } } const box = new ByteBox(); const clone = box.clone; clone.call(box);',
			"const key = 'value'; const box = { get [key]() { return payload; } }; const { [key]: hidden } = box; structuredClone(hidden);",
			'const box = { clone() { return structuredClone(payload); } }; const { clone } = box; clone();',
			'const { value: hidden } = (() => ({ value: payload }))(); structuredClone(hidden);',
			'(async () => { const { value: hidden } = await Promise.resolve({ value: payload }); return structuredClone(hidden); })();',
			'const holder = { nested: { get value() { return payload; } } }; const nested = holder.nested; const { value: hidden } = nested; structuredClone(hidden);',
			'const box = new Proxy({}, { get() { return payload; } }); structuredClone(box.value);',
			"(0, eval)('(bytes) => structuredClone(bytes)')(payload);",
			'const { value: hidden } = (() => ({ value: payload }))(); hiddenByteCloneTag`${hidden}`;'
		]) {
			const mutant = atMarker((EXTERNAL_CLONE_TAG + EXTERNAL_THUNK_CLONE_TAG + PLATFORM_SOURCE), publishPayloadMarker, `${publishPayloadMarker}\n\t\t${bypass}`);
			expect(mutant).not.toBe(PLATFORM_SOURCE);
			expect(() => assertFanoutCopyAuthority(mutant, 'publishWire'), bypass).toThrow();
		}
		const generatorIterationMutant = atMarker((EXTERNAL_CLONE_TAG + PLATFORM_SOURCE), publishPayloadMarker,
			`${publishPayloadMarker}\n\t\tfunction* payloads() { yield payload; } for (const hidden of payloads()) structuredClone(hidden);`);
		expect(() => assertFanoutCopyAuthority(generatorIterationMutant, 'publishWire')).toThrow();
		const taggedPlatformMutant = atMarker((EXTERNAL_CLONE_TAG + PLATFORM_SOURCE), publishPayloadMarker, `${publishPayloadMarker}\n\t\thiddenByteCloneTag\`${'${payload}'}\`;`);
		expect(() => assertFanoutCopyAuthority(taggedPlatformMutant, 'publishWire')).toThrow();
	});

	it('forbids backing-buffer copies while delivering a shared frame', () => {
		expect(() => assertFanoutCopyAuthority(FANOUT_SOURCE, 'deliverStatelessWireFanout')).not.toThrow();
		const deliveryMarker = '\t\tif (send(io, ws, frame, true) !== SEND_THROWN) delivered = true;';
		for (const bypass of [
			'let copiedPayload; copiedPayload = payload; structuredClone(copiedPayload);',
			'const payloadBox = { value: payload }; structuredClone(payloadBox.value);',
			'const payloadBox = {}; payloadBox.value = payload; const { value: alias } = payloadBox; structuredClone(alias);',
			'let payloadBox = {}; payloadBox.value = payload; structuredClone(payloadBox.value);',
			'const [copiedPayload] = [payload]; structuredClone(copiedPayload);',
			'const [...subscriberCopy] = frame;',
			'const [firstByte, ...subscriberTail] = frame;',
			'const { ...subscriberCopy } = frame;',
			'let subscriberCopy; [...subscriberCopy] = frame;',
			'let subscriberCopy; ({ ...subscriberCopy } = frame);',
			'const frameAlias = frame; const [...subscriberCopy] = frameAlias;',
			'const box = { get value() { return frame; } }; const { value: hiddenFrame } = box; const [...subscriberCopy] = hiddenFrame;',
			'const [...subscriberCopy] = true ? frame : [];',
			'const [ignored, { ...subscriberCopy }] = [null, frame];',
			'const { missing: [...subscriberCopy] = frame } = {};',
			'const { missing: { ...subscriberCopy } = frame } = {};',
			'for (const [...subscriberCopy] of [frame]) break;',
			'for (const { ...subscriberCopy } of [frame]) break;',
			'try { throw frame; } catch ([...subscriberCopy]) {}',
			'try { throw frame; } catch ({ ...subscriberCopy }) {}',
			'try { throw frame; } catch (alias) { structuredClone(alias); }',
			'try { throw { value: frame }; } catch ({ value: alias }) { structuredClone(alias); }',
			'try { try { throw frame; } catch (alias) { throw alias; } } catch ([...subscriberCopy]) {}',
			"eval('structuredClone(payload)');"
		]) {
			const mutant = atMarker(FANOUT_SOURCE, deliveryMarker, `\t\t${bypass}\n${deliveryMarker}`);
			expect(mutant).not.toBe(FANOUT_SOURCE);
			expect(() => assertFanoutCopyAuthority(mutant, 'deliverStatelessWireFanout'), bypass).toThrow();
		}
		const getterBindingMutant = atMarker(FANOUT_SOURCE, deliveryMarker,
			'\t\tconst box = { get value() { return frame; } }; const { value: hiddenFrame } = box; const [...subscriberCopy] = hiddenFrame;\n' + deliveryMarker);
		expect(() => assertFanoutCopyAuthority(getterBindingMutant, 'deliverStatelessWireFanout')).toThrow();
		const taggedFanoutMutant = atMarker((EXTERNAL_CLONE_TAG + FANOUT_SOURCE), deliveryMarker, `\t\thiddenByteCloneTag\`${'${frame}'}\`;\n${deliveryMarker}`);
		expect(() => assertFanoutCopyAuthority(taggedFanoutMutant, 'deliverStatelessWireFanout')).toThrow();
	});

	it('forbids whole-frame copies in the production ingress entrypoint', () => {
		expect(() => assertIngressCopyAuthority(INGRESS_SOURCE)).not.toThrow();
		const marker = '\tconst bytes = message instanceof Uint8Array ? message : new Uint8Array(message);';
		for (const bypass of [
			'message.slice();',
			'message.buffer.slice(0);',
			'new Uint8Array(message);',
			'structuredClone(message);',
			'let copiedMessage; copiedMessage = message; structuredClone(copiedMessage);',
			'const messageBox = { value: message }; structuredClone(messageBox.value);',
			'let messageBox = {}; messageBox.value = message; structuredClone(messageBox.value);',
			'const [copiedMessage] = [message]; structuredClone(copiedMessage);',
			'const [...wholeFrameCopy] = message;',
			'const [firstByte, ...wholeFrameTail] = message;',
			'const { ...wholeFrameCopy } = message;',
			'let wholeFrameCopy; [...wholeFrameCopy] = message;',
			'let wholeFrameCopy; ({ ...wholeFrameCopy } = message);',
			'const messageAlias = message; const [...wholeFrameCopy] = messageAlias;',
			'const box = { get value() { return message; } }; const { value: hiddenMessage } = box; const [...wholeFrameCopy] = hiddenMessage;',
			'const [...wholeFrameCopy] = true ? message : [];',
			'const [ignored, { ...wholeFrameCopy }] = [null, message];',
			'const { missing: [...wholeFrameCopy] = message } = {};',
			'const { missing: { ...wholeFrameCopy } = message } = {};',
			'for (const [...wholeFrameCopy] of [message]) break;',
			'for (const { ...wholeFrameCopy } of [message]) break;',
			'try { throw message; } catch ([...wholeFrameCopy]) {}',
			'try { throw message; } catch ({ ...wholeFrameCopy }) {}',
			'try { throw message; } catch (alias) { structuredClone(alias); }',
			'try { throw { value: message }; } catch ({ value: alias }) { structuredClone(alias); }',
			'try { try { throw message; } catch (alias) { throw alias; } } catch ([...wholeFrameCopy]) {}',
			'class ByteBox { static get value() { return message; } } try { throw ByteBox.value; } catch ([...copy]) {}',
			'class ByteBox { static get value() { return message; } } structuredClone(ByteBox.value);',
			'function* messages() { yield message; } structuredClone(messages().next().value);',
			'function getMessage(value = message) { return value; } structuredClone(getMessage());',
			'const box = { nested: { get value() { return message; } } }; structuredClone(box.nested.value);',
			'hiddenThunkCloneTag`${() => message}`;',
			'async function cloneMessage(value = message) { return structuredClone(value); } cloneMessage();'
		]) {
			const mutant = atMarker((EXTERNAL_THUNK_CLONE_TAG + INGRESS_SOURCE), marker, `\t${bypass}\n${marker}`);
			expect(mutant).not.toBe(INGRESS_SOURCE);
			expect(() => assertIngressCopyAuthority(mutant), bypass).toThrow();
		}
		const getterBindingMutant = atMarker(INGRESS_SOURCE, marker,
			'\tconst box = { get value() { return message; } }; const { value: hiddenMessage } = box; const [...wholeFrameCopy] = hiddenMessage;\n' + marker);
		expect(() => assertIngressCopyAuthority(getterBindingMutant)).toThrow();
		const taggedIngressMutant = atMarker((EXTERNAL_CLONE_TAG + INGRESS_SOURCE), marker, `\thiddenByteCloneTag\`${'${message}'}\`;\n${marker}`);
		expect(() => assertIngressCopyAuthority(taggedIngressMutant)).toThrow();
	});

	it('allows caught non-binary values, suppressed throws, and constant tags', () => {
		const platformMarker = '\t\tconst payload = !statelessEncodes ? null : isRelay ? relayStatelessWirePayload(wire, event, data, topic) : prepared !== null && prepared.encoded ? prepared.payload : encodeStatelessWirePayload(wire, event, data);';
		const platformClean = atMarker((EXTERNAL_CLONE_TAG + EXTERNAL_THUNK_CLONE_TAG + PLATFORM_SOURCE), platformMarker,
			platformMarker + '\n' +
			'\t\t{ const payload = 1; structuredClone(payload); }\n' +
			'\t\tconst payloadView = payload.subarray(0); void payloadView;\n' +
			'\t\ttry { throw {}; } catch ({ missing: alias = 1 }) { structuredClone(alias); }\n' +
			'\t\tfunction throwUnrelated() { throw { ok: true }; }\n' +
			'\t\ttry { throwUnrelated(); } catch (alias) { structuredClone(alias); }\n' +
			'\t\tfunction getConstant() { return 1; }\n' +
			'\t\thiddenByteCloneTag`${getConstant()}`;\n' +
			'\t\tconst box = { get value() { return 1; } };\n' +
			'\t\thiddenByteCloneTag`${box.value}`;\n' +
			'\t\tfunction hasPayload() { return payload !== null; }\n' +
			'\t\thiddenByteCloneTag`${hasPayload()}`;\n' +
			'\t\tfunction stringifyPayload() { return `${payload}`; }\n' +
			'\t\thiddenByteCloneTag`${stringifyPayload()}`;\n' +
			'\t\tclass ConstantBox { static get value() { return [1]; } }\n' +
			'\t\ttry { throw ConstantBox.value; } catch ([...constantCopy]) { void constantCopy; }\n' +
			'\t\tstructuredClone(ConstantBox.value);\n' +
			'\t\tfunction* constants() { yield 1; }\n' +
			'\t\tstructuredClone(constants().next().value);\n' +
			'\t\tfunction getDefault(value = 1) { return value; }\n' +
			'\t\tstructuredClone(getDefault());\n' +
			'\t\tconst constantBox = { nested: { get value() { return 1; } } };\n' +
			'\t\tstructuredClone(constantBox.nested.value);\n' +
			'\t\thiddenThunkCloneTag`${() => 1}`;\n' +
			'\t\tasync function cloneDefault(value = 1) { return structuredClone(value); }\n' +
			'\t\tcloneDefault();');
		expect(() => assertFanoutCopyAuthority(platformClean, 'publishWire')).not.toThrow();

		const fanoutMarker = '\t\tif (send(io, ws, frame, true) !== SEND_THROWN) delivered = true;';
		const fanoutClean = atMarker((EXTERNAL_CLONE_TAG + FANOUT_SOURCE), fanoutMarker,
			'\t\t{ const payload = 1; const [...scalarCopy] = [payload]; void scalarCopy; }\n' +
			'\t\tconst frameView = frame.subarray(0); void frameView;\n' +
			'\t\ttry { throw [1]; } catch ([...unrelated]) { void unrelated; }\n' +
			'\t\ttry { try { throw frame; } catch {} } catch ([...unreachable]) {}\n' +
			'\t\thiddenByteCloneTag`constant`;\n' + fanoutMarker);
		expect(() => assertFanoutCopyAuthority(fanoutClean, 'deliverStatelessWireFanout')).not.toThrow();

		const ingressMarker = '\tconst bytes = message instanceof Uint8Array ? message : new Uint8Array(message);';
		const ingressClean = atMarker((EXTERNAL_CLONE_TAG + EXTERNAL_THUNK_CLONE_TAG + INGRESS_SOURCE), ingressMarker,
			'\t{ const message = 1; structuredClone(message); }\n' +
			'\tconst messageView = message.subarray(0); void messageView;\n' +
			'\ttry { throw [1]; } catch ([...unrelated]) { void unrelated; }\n' +
			'\ttry { try { throw message; } catch {} } catch ([...unreachable]) {}\n' +
			'\thiddenByteCloneTag`constant`;\n' +
			'\tclass ConstantBox { static get value() { return [1]; } }\n' +
			'\ttry { throw ConstantBox.value; } catch ([...constantCopy]) { void constantCopy; }\n' +
			'\tstructuredClone(ConstantBox.value);\n' +
			'\tfunction* constants() { yield 1; }\n' +
			'\tstructuredClone(constants().next().value);\n' +
			'\tfunction getDefault(value = 1) { return value; }\n' +
			'\tstructuredClone(getDefault());\n' +
			'\tconst constantBox = { nested: { get value() { return 1; } } };\n' +
			'\tstructuredClone(constantBox.nested.value);\n' +
			'\thiddenThunkCloneTag`${() => 1}`;\n' +
			'\tasync function cloneDefault(value = 1) { return structuredClone(value); }\n' +
			'\tcloneDefault();\n' + ingressMarker);
		expect(() => assertIngressCopyAuthority(ingressClean)).not.toThrow();
	});

	it('proves the scaling detector can fail', () => {
		expect(() => assertScaleInvariant('deliberately scaling control', 1, 6))
			.toThrow('deliberately scaling control: scaled from 1 to 6');
		expect(() => assertScaleInvariant('vacuous control', 0, 0))
			.toThrow('vacuous control: small fixture exercised zero operations');
	});
});

const TOPIC = 'io-budget:fanout';
const CAP = 'io-budget.stateless:1';
const BATCH_CAP = 'io-budget.batch:1';

function scriptedSubscriber(capability, topic = TOPIC) {
	const ud = {};
	ud[WS_SUBSCRIPTIONS] = new Set([topic]);
	ud[WS_CAPS] = new Set([capability]);
	return {
		writes: 0,
		frames: [],
		getUserData() { return ud; },
		send(value, binary) { this.writes++; this.frames.push({ value, binary }); return 1; },
		close() {}
	};
}

let productionModulesPromise;
function productionModules() {
	if (!productionModulesPromise) {
		if (!buildFixtureOnce('default')) throw new Error('production fixture failed to build');
		const built = path.join(ROOT, 'test/fixture', variantOut('default'));
		productionModulesPromise = Promise.all([
			import(pathToFileURL(path.join(built, 'handler/platform.js')).href),
			import(pathToFileURL(path.join(built, 'handler/state.js')).href),
			import(pathToFileURL(path.join(built, 'wire.js')).href)
		]);
	}
	return productionModulesPromise;
}

let productionMeasurementId = 0;
async function measureProductionStatelessFanout(subscriberCount) {
	const [{ platform }, state, productionWire] = await productionModules();
	const id = ++productionMeasurementId;
	const topic = `${TOPIC}:${id}`;
	const capability = `${CAP}:${id}`;
	const sockets = Array.from({ length: subscriberCount }, () => scriptedSubscriber(capability, topic));
	const counts = { encodes: 0, frameBuilds: 0, allocations: 0, copies: 0 };
	const wire = {
		capability,
		schemaVersion: 1,
		encode() { counts.encodes++; return Uint8Array.of(7, 8, 9); }
	};
	for (const ws of sockets) {
		const ud = ws.getUserData();
		ud[WS_TOPIC_IDS] = { byName: new Map([[topic, 1]]), next: 2 };
		state.wsConnections.add(ws);
		state.capCounts.adjust(null, ud[WS_CAPS]);
	}
	productionWire.setBinaryFrameIO({
		allocate(length) {
			// The structural gate pins one allocation per build, so this boundary
			// counts both the builder invocation and its destination allocation.
			counts.frameBuilds++;
			counts.allocations++;
			return new Uint8Array(length);
		},
		copy(target, source, offset) {
			counts.copies++;
			target.set(source, offset);
		}
	});
	try {
		expect(platform.publishWire(topic, 'tick', { n: 1 }, wire, { seq: false, relay: false })).toBe(true);
	} finally {
		productionWire.resetBinaryFrameIO();
		for (const ws of sockets) {
			state.capCounts.adjust(ws.getUserData()[WS_CAPS], null);
			state.wsConnections.delete(ws);
		}
		state.topicPublishStats.delete(topic);
		state.topicSeqs.delete(topic);
		state.maxSeenSeq.delete(topic);
		state.sharedTopics.delete(topic);
	}
	const binaryFrames = sockets.flatMap((ws) => ws.frames.filter((frame) => frame.binary).map((frame) => frame.value));
	return {
		...counts,
		writes: sockets.reduce((sum, ws) => sum + ws.writes, 0),
		distinctFrames: new Set(binaryFrames).size
	};
}

function measureStatefulBatch(entryCount) {
	let encodes = 0;
	const wire = {
		capability: BATCH_CAP,
		schemaVersion: 1,
		encode() { encodes++; return Uint8Array.of(1); }
	};
	const ws = scriptedSubscriber(BATCH_CAP);
	const entries = Array.from({ length: entryCount }, (_, n) => ({ data: { n } }));
	deliverStatefulWireBatch({
		wire,
		event: 'tick',
		// Payloads, not caller entries: the fan-out is handed values the batch
		// already read, so it never re-reads application-owned objects.
		datas: entries.map(({ data }) => data),
		envelopes: entries.map(({ data }) => JSON.stringify({ topic: TOPIC, event: 'tick', data })),
		seqs: entries.map((_, index) => index + 1),
		state: { schemaVersion: 1 },
		ws,
		ud: ws.getUserData(),
		topic: TOPIC,
		ensureId: () => 1,
		poison: () => { throw new Error('unexpected wire-id poison'); },
		send(target) { target.writes++; return 1; }
	});
	return { encodes, writes: ws.writes };
}

describe('deterministic production WebSocket fan-out budgets', () => {
	// A cold fixture build has its own setup deadline, separate from the
	// already-loaded production operation whose exact I/O counts we assert.
	beforeAll(async () => { await productionModules(); }, 400000);

	it('6x stateless subscribers do not multiply production encode, frame-build, allocation, or copy counts', async () => {
		const small = await measureProductionStatelessFanout(1);
		const large = await measureProductionStatelessFanout(6);
		assertScaleInvariant('stateless codec encodes', small.encodes, large.encodes);
		assertScaleInvariant('stateless frame builds', small.frameBuilds, large.frameBuilds);
		assertScaleInvariant('stateless frame allocations', small.allocations, large.allocations);
		assertScaleInvariant('stateless frame copies', small.copies, large.copies);
		assertScaleInvariant('stateless distinct frames', small.distinctFrames, large.distinctFrames);
		expect(small).toEqual({ encodes: 1, frameBuilds: 1, allocations: 1, copies: 1, writes: 1, distinctFrames: 1 });
		expect(large).toEqual({ encodes: 1, frameBuilds: 1, allocations: 1, copies: 1, writes: 6, distinctFrames: 1 });
	}, 20000);

	it('6x batch entries remain one encode and one socket write per subscriber', () => {
		const small = measureStatefulBatch(1);
		const large = measureStatefulBatch(6);
		assertScaleInvariant('batch codec encodes', small.encodes, large.encodes);
		assertScaleInvariant('batch socket writes', small.writes, large.writes);
		expect(small).toEqual({ encodes: 1, writes: 1 });
		expect(large).toEqual({ encodes: 1, writes: 1 });
	});

});
