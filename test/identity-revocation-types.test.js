import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';

it('types the public registry, the keep socket, registered close tokens and synchronous selectors', () => {
	const fixture = fileURLToPath(new URL('./identity-revocation-consumer.mts', import.meta.url));
	const source = `
import { createRevocation, RevocationError, features, type RevocationErrorCode } from 'svelte-adapter-uws/plugins/revocation';
import type { WebSocketHandler } from 'svelte-adapter-uws';
import type { WebSocket } from 'uWebSockets.js';
type User = { tenantAccount?: string };
declare const socket: WebSocket<User>;
const registry = createRevocation<User>({ key: data => data.tenantAccount, releaseHeld: identity => identity.length > 0 });
const handler: WebSocketHandler<User> = { ...registry.hooks };
const admitted: boolean = registry.hooks.open(socket);
const count: number = registry.revoke('user', { keep: socket, reason: 'policy' });
const feature: true = features.identityRevocation;
try { registry.revoke('other'); } catch (error) {
	if (error instanceof RevocationError) { const code: RevocationErrorCode = error.code; }
}
// @ts-expect-error Only registered close reason tokens are accepted.
registry.revoke('user', { reason: 'free text' });
// @ts-expect-error The identity selector is synchronous.
createRevocation<User>({ key: async data => data.tenantAccount });
// @ts-expect-error Release any existing holds synchronously.
createRevocation<User>({ key: data => data.tenantAccount, releaseHeld: async () => {} });
`;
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
}, 30_000);
