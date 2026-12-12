import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';

it('checks public imports and calls in a strict NodeNext consumer', () => {
	const fixture = fileURLToPath(new URL('./public-values.mts', import.meta.url)).replaceAll('\\', '/');
	const source = `
import { upgradeResponse } from 'svelte-adapter-uws/upgrade-response';
// @ts-expect-error The brand is private to the helper.
import { upgradeResponseBrand } from 'svelte-adapter-uws/upgrade-response';
const result = upgradeResponse({ id: 1 });
const id: number = result.userData.id;
// @ts-expect-error Plain user data cannot impersonate a branded response.
const fake: typeof result = { __upgradeResponse: true, userData: { id: 1 }, headers: undefined };
`;
	const options = {
		strict: true, noEmit: true, skipLibCheck: false, exactOptionalPropertyTypes: true,
		module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2022, types: []
	};
	const host = ts.createCompilerHost(options);
	const read = host.readFile;
	host.readFile = (file) => file.replaceAll('\\', '/') === fixture ? source : read(file);
	const program = ts.createProgram([fixture], options, host);
	expect(ts.formatDiagnostics(ts.getPreEmitDiagnostics(program), host)).toBe('');
}, 60000);
