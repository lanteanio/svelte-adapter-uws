import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';

function checkTypes(fixtureUrl, source) {
	const fixture = fileURLToPath(fixtureUrl);
	const options = {
		strict: true, noEmit: true, skipLibCheck: true,
		module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2022, types: []
	};
	const host = ts.createCompilerHost(options);
	const getSource = host.getSourceFile;
	const isFixture = path => path.replaceAll('\\', '/') === fixture.replaceAll('\\', '/');
	host.getSourceFile = (path, ...args) => isFixture(path)
		? ts.createSourceFile(path, source, options.target)
		: getSource(path, ...args);
	const program = ts.createProgram([fixture], options, host);
	const diagnostics = ts.getPreEmitDiagnostics(program);
	expect(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
		getCanonicalFileName: path => path, getCurrentDirectory: () => process.cwd(), getNewLine: () => '\n'
	})).toBe('');
}

it('types committed drain output, eviction stats, and the untouched failure cause for a consumer', () => {
	const source = `
import {
	createSmoothAuthority,
	SmoothDrainError,
	features,
	type SmoothDrainResult,
	type SmoothAuthorityStats,
	type SmoothEntityEvictionStats,
	type SmoothEvictReason
} from '../src/plugins/smooth/server.js';
import { createMetricProfile, METRIC_SOURCE_GROUPS, type MetricSource } from '../src/observability.js';
const source: MetricSource = 'smooth';
const signals = METRIC_SOURCE_GROUPS.smooth;
createMetricProfile({ sources: [source] });
type State = { x: number };
const evictionFlag: true = features.evictionStats;
const authority = createSmoothAuthority<State, number>({
	apply: (state, delta) => ({ x: state.x + delta }),
	onEvict: (key: string, count: number, reason: SmoothEvictReason) => {
		const r: 'client' | 'server' = reason;
		void key; void count; void r;
	},
	metrics: { counter: () => ({ inc: () => {} }) }
});
const result: SmoothDrainResult<State> = authority.drain();
const borrowed = authority.drain({ reuse: true });
const borrowedX: number = borrowed.updates[0].state.x;
void borrowedX;
// @ts-expect-error borrowed tick entries belong to the authority.
borrowed.acks[0].id = 0;
// @ts-expect-error borrowed arrays belong to the authority.
borrowed.updates.length = 0;
result.updates.length = 0;
const error = new SmoothDrainError<State>(undefined, result);
const x: number = error.partial.updates[0].state.x;
const code: 'SMOOTH_DRAIN_FAILED' = error.code;
const key: string | null = error.key;
const commandId: number | null = error.commandId;
const failureKey: string = error.failures[0].key;
const failureCause: unknown = error.failures[0].cause;
const fullStats: SmoothAuthorityStats = authority.stats();
const entityStats: SmoothEntityEvictionStats | undefined = authority.stats('p1');
const rec = authority.get('p1');
const ce: number | undefined = rec?.clientEvicted;
const se: number | undefined = rec?.serverEvicted;
const totalEvicted: number = fullStats.evicted.total + (entityStats?.total ?? 0) + (ce ?? 0) + (se ?? 0);
void evictionFlag; void totalEvicted;
createSmoothAuthority<State, number>({ apply: state => state, validateCommand: (value: unknown) => typeof value === 'number' });
// @ts-expect-error onEvict reason is strictly 'client' | 'server'.
createSmoothAuthority<State, number>({ apply: state => state, onEvict: (_k, _c, r: 'other') => { void r; } });
// @ts-expect-error State remains typed through the error result.
const wrong: string = error.partial.acks[0].state.x;
try { authority.drain(); } catch (caught) {
	if (caught instanceof SmoothDrainError) {
		const partial: SmoothDrainResult = caught.partial;
		const cause: unknown = caught.cause;
		// @ts-expect-error Arbitrary thrown values are not necessarily Errors.
		const message: string = caught.cause.message;
	}
}
`;
	checkTypes(new URL('./smooth-drain-consumer.mts', import.meta.url), source);
}, 30_000);

it('types CRDT authority byte budgets, admitUpdate results, and CrdtAuthorityError for a consumer', () => {
	const source = `
import {
	createCrdtAuthority,
	CrdtAuthorityError,
	features,
	type CrdtApplyResult,
	type CrdtRefusalCode,
	type CrdtUpdateSource
} from '../src/plugins/crdt/replica.js';
const budgetFlag: true = features.documentBudget;
const rootLimitFlag: true = features.rootTypesLimit;
const samePosFlag: true = features.samePositionInsertLimit;
const auth = createCrdtAuthority({
	maxUpdateBytes: 1024,
	maxDocumentBytes: 4096,
	maxClusterUpdateBytes: 2048,
	maxRootTypes: 1024,
	maxSubdocuments: 1024,
	maxSamePositionInserts: 256,
	maxUpdateStructs: 4096,
	maxUpdateCopies: 2 ** 27
});
const src: CrdtUpdateSource = 'cluster';
const res: CrdtApplyResult = auth.admitUpdate('doc', new Uint8Array([0, 0]), { source: src });
if (res.applied) {
	const out: Uint8Array = res.bytes;
	const c: null = res.code;
	const docBytes: number = res.documentBytes;
	void out; void c; void docBytes;
} else if (res.ok) {
	const dup: 'DUPLICATE' = res.code;
	const docBytes: number = res.documentBytes;
	void dup; void docBytes;
} else {
	const refusal: CrdtRefusalCode = res.code;
	const limit: number | undefined = res.limit;
	const actual: number | undefined = res.actual;
	void refusal; void limit; void actual;
}
const bytes: number | null = auth.documentBytes('doc');
const err = new CrdtAuthorityError('ROOT_TYPES_LIMIT_EXCEEDED', 'too many roots', { limit: 1024, actual: 1025 });
const errCode: 'DOCUMENT_TOO_LARGE' | 'ROOT_TYPES_LIMIT_EXCEEDED' | 'UPDATE_TOO_COMPLEX' | 'MALFORMED_UPDATE' = err.code;
// @ts-expect-error source must be 'client' or 'cluster'.
auth.admitUpdate('doc', new Uint8Array([0, 0]), { source: 'peer' });
void budgetFlag; void rootLimitFlag; void samePosFlag; void bytes; void errCode;
`;
	checkTypes(new URL('./crdt-replica-consumer.mts', import.meta.url), source);
}, 30_000);

it('types the action payload and acknowledgement on a Smooth command binding', () => {
	const source = `
import {
	createSmoothAuthority, features, smoothCommandV2IngressCodec, registerIngress,
	encodeSmoothActionV2, decodeSmoothCommandV2, CMD_OP_ACTION, CMD_ACTION_FLAG_XY,
	type SmoothCommandV2ActionMessage
} from 'svelte-adapter-uws/plugins/smooth';
import { createCommandBundler, type SmoothCommandV2ActionOptions } from 'svelte-adapter-uws/plugins/smooth/client';
type Input = { delta: number };
type Select = { target: string };
const op: 4 = CMD_OP_ACTION;
const xy: 2 = CMD_ACTION_FLAG_XY;
const supported: true = features.commandV2;
const authority = createSmoothAuthority<number, Input>({ apply: (state, input) => state + input.delta });
const codec = smoothCommandV2IngressCodec<Input, Select>({
	authority,
	onAction(ws, target, msg) {
		const item: SmoothCommandV2ActionMessage<Select> = msg;
		const op: 'action' = item.op;
		const selected: string | undefined = item.data?.target;
	}
});
registerIngress(codec.kind, codec);
const batch = createCommandBundler<Input>({ send(bytes, version) { const schema: 2 = version; return true; } });
batch.push(1, {delta: 2});
batch.flush();
const confirmed: boolean = batch.acknowledge(1);
const msg: SmoothCommandV2ActionOptions<Select> = { data: { target: 'shape' } };
batch.sendAction<Select>(msg);
const payload = encodeSmoothActionV2<Select>(msg);
const decoded = decodeSmoothCommandV2<Input, Select>(payload);
if (decoded?.op === 'action') { const cmd: Select | undefined = decoded.data; }
// @ts-expect-error acknowledgement ids are numbers
batch.acknowledge('1');
// @ts-expect-error action payload is application typed
batch.sendAction<Select>({data: {target: 10}});
`;
	checkTypes(new URL('./command-wire-consumer.mts', import.meta.url), source);
}, 30_000);

it('types the drawn values by the names of the glide option, without a check for undefined', () => {
	checkTypes(new URL('./smooth-glide-consumer.mts', import.meta.url), `
import { createSmoothChannel, type SmoothChannel, type SmoothRemoteVisitor } from '../src/plugins/smooth/client.js';
type State = { x: number; y: number; z: number; yaw: number };
const base = {
	apply: (state: State, command: { dx: number }) => ({ ...state, x: state.x + command.dx }),
	initial: { x: 0, y: 0, z: 0, yaw: 0 },
	transport: { sendCommand() {}, sync: async () => null }
};
const gliding = createSmoothChannel({ ...base, glide: { z: 'linear', yaw: 'radians' } });
const { local } = gliding.sample((_key, _x, _y, _state, _freshness, glide) => { const yaw: number = glide.yaw; void yaw; });
const z: number = local.glide.z;
// @ts-expect-error not a field of the option
local.glide.pitch;
const plain = createSmoothChannel(base);
// @ts-expect-error undefined without the option
plain.sample().local.glide.z;
const visitor: SmoothRemoteVisitor<State> = (key, x, y, state, freshness) => { void [key, x, y, state.z, freshness]; };
gliding.sample(visitor);
plain.forEachRemote(visitor);
const either: SmoothChannel<State>[] = [gliding, plain];
// @ts-expect-error no such kind
createSmoothChannel({ ...base, glide: { yaw: 'angle' } });
void [z, either];
`);
}, 30_000);
