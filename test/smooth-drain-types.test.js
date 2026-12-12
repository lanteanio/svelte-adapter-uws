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
});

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
const auth = createCrdtAuthority({
	maxUpdateBytes: 1024,
	maxDocumentBytes: 4096,
	maxClusterUpdateBytes: 2048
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
const err = new CrdtAuthorityError('DOCUMENT_TOO_LARGE', 'too large', { limit: 4096, actual: 5000 });
const errCode: 'DOCUMENT_TOO_LARGE' | 'MALFORMED_UPDATE' = err.code;
// @ts-expect-error source must be 'client' or 'cluster'.
auth.admitUpdate('doc', new Uint8Array([0, 0]), { source: 'peer' });
void budgetFlag; void bytes; void errCode;
`;
	checkTypes(new URL('./crdt-replica-consumer.mts', import.meta.url), source);
});
