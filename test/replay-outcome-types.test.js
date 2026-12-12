import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';

it('types ReplayPublishOutcome variants, synchronous ReplayBuffer, and async ReplayOutcomePublisher cleanly', () => {
	const fixture = fileURLToPath(new URL('./replay-outcome-consumer.mts', import.meta.url));
	const source = `
import {
	createReplay,
	features,
	type ReplayBuffer,
	type ReplayOutcomePublisher,
	type ReplayPublishOutcome,
	type ReplayPublishPhase
} from '../src/plugins/replay/server.js';
import type { Platform } from '../src/index.js';

const replay: ReplayBuffer = createReplay();
declare const platform: Platform;
const supported: true = replay.features.callerSeq;
// @ts-expect-error The buffer's capability record is read-only.
replay.features.callerSeq = false;
// @ts-expect-error Replacing the whole record is also forbidden.
replay.features = features;
void supported;

// Synchronous ReplayBuffer.publish returns ReplayPublishOutcome directly (never a Promise union).
const syncOutcome: ReplayPublishOutcome = replay.publish(platform, 'chat', 'created', { id: 1 });
replay.publish(platform, 'chat', 'created', null, null);
replay.publish(platform, 'chat', 'created', null, { seq: undefined });
// @ts-expect-error null is permitted for the options object only.
replay.publish(platform, 'chat', 'created', null, { seq: null });
const phase: ReplayPublishPhase = syncOutcome.phase;
const maybeErr: unknown = syncOutcome.error;

function handleOutcome(outcome: ReplayPublishOutcome): number | null {
	switch (outcome.outcome) {
		case 'committed': {
			const persisted: true = outcome.persisted;
			const broadcasted: boolean = outcome.broadcasted;
			const p: 'complete' = outcome.phase;
			const seq: number = outcome.seq;
			const noErr: undefined = outcome.error;
			void persisted; void broadcasted; void p; void noErr;
			return seq;
		}
		case 'storage-rejected': {
			const persisted: false = outcome.persisted;
			const broadcasted: false = outcome.broadcasted;
			const p: 'storage' = outcome.phase;
			const noSeq: undefined = outcome.seq;
			void persisted; void broadcasted; void p; void noSeq;
			return null;
		}
		case 'degraded': {
			const persisted: false = outcome.persisted;
			const broadcasted: boolean = outcome.broadcasted;
			const p: 'complete' = outcome.phase;
			const noSeq: undefined = outcome.seq;
			void persisted; void broadcasted; void p; void noSeq;
			return null;
		}
		case 'fanout-failed': {
			const persisted: true = outcome.persisted;
			const broadcasted: null = outcome.broadcasted;
			const p: 'fanout' = outcome.phase;
			const seq: number = outcome.seq;
			void persisted; void broadcasted; void p;
			return seq;
		}
		case 'retention-failed': {
			const persisted: true = outcome.persisted;
			const broadcasted: boolean | null = outcome.broadcasted;
			const p: 'retention' = outcome.phase;
			const seq: number = outcome.seq;
			void persisted; void broadcasted; void p;
			return seq;
		}
		case 'indeterminate': {
			const persisted: boolean | null = outcome.persisted;
			const broadcasted: boolean | null = outcome.broadcasted;
			const p: 'storage' | 'retention' | 'fanout' = outcome.phase;
			const seq: number | undefined = outcome.seq;
			void persisted; void broadcasted; void p;
			return seq ?? null;
		}
	}
}

// Asynchronous durable backend implements ReplayOutcomePublisher<Promise<ReplayPublishOutcome>> cleanly.
const asyncStore: ReplayOutcomePublisher<Promise<ReplayPublishOutcome>> = {
	async publish(_p, _topic, _event, _data, _options) {
		return {
			outcome: 'storage-rejected',
			persisted: false,
			broadcasted: false,
			phase: 'storage',
			error: new Error('insert failed')
		};
	}
};

// Generic helper accepts both synchronous ReplayBuffer and asynchronous shared backends.
async function publishAny(target: ReplayOutcomePublisher): Promise<number | null> {
	const options = target.features?.callerSeq === true ? { seq: 42 } : undefined;
	return handleOutcome(await target.publish(platform, 'chat', 'msg', null, options));
}

// @ts-expect-error The direct result is never a boolean.
const legacy: boolean = syncOutcome;
// @ts-expect-error No second publish entry point.
replay.publishOutcome(platform, 'chat', 'created');
void phase;
void maybeErr;
void publishAny(replay);
void publishAny(asyncStore);
`;

	let previousProgram;
	for (const exactOptionalPropertyTypes of [false, true]) {
		const options = {
			strict: true, exactOptionalPropertyTypes, noEmit: true, skipLibCheck: true,
			module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2022, types: []
		};
		const host = ts.createCompilerHost(options);
		const getSource = host.getSourceFile;
		const isFixture = (p) => p.replaceAll('\\', '/') === fixture.replaceAll('\\', '/');
		host.getSourceFile = (p, ...args) => isFixture(p)
			? ts.createSourceFile(p, source, options.target)
			: getSource(p, ...args);
		const program = ts.createProgram([fixture], options, host, previousProgram);
		previousProgram = program;
		const diagnostics = ts.getPreEmitDiagnostics(program);
		expect(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
			getCanonicalFileName: (p) => p, getCurrentDirectory: () => process.cwd(), getNewLine: () => '\n'
		}), `exactOptionalPropertyTypes=${exactOptionalPropertyTypes}`).toBe('');
	}
}, 30_000);
