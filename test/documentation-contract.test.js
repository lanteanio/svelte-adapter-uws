import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { validateReadme } from '../scripts/check-documentation-contract.js';

const metadata = {
	optionalDependencies: {
		'uWebSockets.js': 'https://github.com/uNetworking/uWebSockets.js/archive/refs/tags/v21.2.3.tar.gz'
	}
};
const readme = [
	'<!-- documentation-paths:start -->',
	'| Need | Route | Owner |',
	'| --- | --- | --- |',
	'| Try it | [First route](#try--deploy) | `README.md` |',
	'| Learn | [Tutorial](https://svelte-realtime.dev/tutorial) | svelte-realtime.dev |',
	'<!-- documentation-paths:end -->',
	'## Try & Deploy',
	'<!-- compatibility:start -->',
	'The adapter fetches uWebSockets.js **v21.2.3**.',
	'<!-- compatibility:end -->'
].join('\n');

describe('README documentation links', () => {
	it('checks the current README against the package dependency', () => {
		expect(validateReadme(readFileSync(new URL('../README.md', import.meta.url), 'utf8'))).toEqual([]);
	});

	it('accepts edits to labels, section length and unlinked headings', () => {
		const edited = 'Introduction\n'.repeat(200) + readme.replace('First route', 'HTTP') + '\n## More\nNew text\n';
		expect(validateReadme(edited, metadata)).toEqual([]);
	});

	it('checks actual heading anchors and ignores fenced headings', () => {
		const changed = readme.replace('## Try & Deploy', '```md\n## Try & Deploy\n```');
		expect(validateReadme(changed, metadata)).toContain('no heading in README.md produces #try--deploy');
	});

	it('rejects a missing table or a route rendered as plain text', () => {
		expect(validateReadme('```md\n' + readme + '\n```', metadata))
			.toContainEqual(expect.stringContaining('Expected one documentation paths table'));
		expect(validateReadme(readme.replace('[First route](#try--deploy)', 'First route'), metadata))
			.toContainEqual(expect.stringContaining('Missing documentation link'));
	});

	it.each(['http://svelte-realtime.dev', 'https://svelte-realtime.dev.example.com', 'https://other@svelte-realtime.dev'])('rejects a site route under %s', origin => {
		expect(validateReadme(readme.replace('https://svelte-realtime.dev', origin), metadata))
			.toContainEqual(expect.stringContaining('Expected an HTTPS documentation route'));
	});

	it('rejects incorrect route ownership', () => {
		expect(validateReadme(readme.replace('`README.md`', 'svelte-realtime.dev'), metadata))
			.toContain('#try--deploy must be owned by README.md');
		expect(validateReadme(readme.replace(' | svelte-realtime.dev |', ' | README.md |'), metadata))
			.toContain('https://svelte-realtime.dev/tutorial must be owned by svelte-realtime.dev');
	});

	it('reports a stale native release and allows unrelated versions', () => {
		expect(validateReadme(readme + '\nAnother tool uses v5.0.0.', metadata)).toEqual([]);
		expect(validateReadme(readme.replace('v21.2.3', 'v21.2.30'), metadata))
			.toContainEqual(expect.stringContaining('uWebSockets.js release from package.json: v21.2.3'));
	});
});
