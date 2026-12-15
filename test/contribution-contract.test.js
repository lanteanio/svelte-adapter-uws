import { describe, it, expect } from 'vitest';
import { existsSync, globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import MarkdownIt from 'markdown-it';
import { parse as parseYaml } from 'yaml';
import { linksOf, packageFiles } from '../scripts/check-links.js';

const read = (path) => readFileSync(fileURLToPath(new URL('../' + path, import.meta.url)), 'utf8');
const markdown = new MarkdownIt({ html: true });
const contributorTarget = './CONTRIBUTING.md';
const pkg = JSON.parse(read('package.json'));
const repository = pkg.repository.url.replace(/^git\+|\.git$/g, '');

// The two-column command index also mentions every lane. Read the actual
// table cells so a row in that index cannot stand in for the detailed one.
function laneTableRows(source) {
	const rows = [];
	let cells;
	for (const token of markdown.parse(source, {})) {
		if (token.type === 'tr_open') cells = [];
		if (cells && token.type === 'inline') cells.push(token.children
			.filter(part => part.type === 'text' || part.type === 'code_inline')
			.map(part => part.content).join('').trim());
		if (token.type === 'tr_close') {
			if (cells.length >= 4) rows.push(cells);
			cells = null;
		}
	}
	return rows;
}

function checkCloneJourney(source) {
	const fence = markdown.parse(source, {}).find(token =>
		token.type === 'fence' && /^(bash|sh|shell)\b/.test(token.info.trim()));
	expect(fence, 'no shell example').toBeDefined();
	const [clone, cd, ...commands] = fence.content.split(/\r?\n/)
		.map(line => line.replace(/(^|\s+)#.*$/, '').trim()).filter(Boolean)
		.map(line => line.split(/\s+/));
	expect(clone.slice(0, 2)).toEqual(['git', 'clone']);
	const { values, positionals } = parseArgs({
		args: clone.slice(2), allowPositionals: true,
		options: {
			branch: { type: 'string', short: 'b' },
			'single-branch': { type: 'boolean' },
			depth: { type: 'string' }
		}
	});
	expect(values.branch).toBe('dev');
	if (values.depth !== undefined) expect(values.depth).toMatch(/^[1-9]\d*$/);
	expect([1, 2]).toContain(positionals.length);
	expect(positionals[0].replace(/\.git$/, '')).toBe(repository);
	expect(cd).toEqual(['cd', positionals[1] ?? pkg.name]);
	const scripts = commands.map(([npm, run, script, ...rest]) => {
		expect(rest).toEqual([]);
		expect(npm).toBe('npm');
		expect(['run', 'run-script']).toContain(run);
		expect(pkg.scripts[script], script).toBeTruthy();
		return script;
	});
	expect(scripts).toEqual(['bootstrap', 'smoke', 'verify:fast', 'verify:pr']);
}

describe('public contribution contract', () => {
	it('links to a copyable clone-to-fast-green journey', () => {
		const readme = read('README.md');
		const contributing = read('CONTRIBUTING.md');
		expect(linksOf(readme).some(link => link.target === contributorTarget)).toBe(true);
		checkCloneJourney(contributing);
		const packed = new Set(packageFiles());
		for (const relative of ['CONTRIBUTING.md', 'docs/releasing.md', 'SECURITY.md']) {
			expect(packed.has(relative), relative).toBe(true);
		}
	});

	it('rejects contributor routes hidden in comments or code fences', () => {
		const route = '[Contributing](./CONTRIBUTING.md)';
		for (const hidden of ['<!-- ' + route + ' -->', '~~~markdown\n' + route + '\n~~~']) {
			expect(linksOf(hidden)).toEqual([]);
		}
	});

	it('binds the clone journey to its first rendered shell fence', () => {
		const contributing = read('CONTRIBUTING.md');
		const broken = ['~~~sh', 'git clone -b dev ' + repository, 'cd ' + pkg.name, 'npm run missing-script', '~~~'];
		expect(() => checkCloneJourney(broken.join('\n') + '\n' + contributing)).toThrow(/missing-script/);
	});

	it('routes structured issues and private security reports', () => {
		const config = parseYaml(read('.github/ISSUE_TEMPLATE/config.yml'));
		expect(config.blank_issues_enabled).toBe(false);
		const destinations = config.contact_links.map(link => link.url);
		expect(destinations).toContain(repository + '/security/advisories/new');
		expect(destinations.some(url => url.includes('/discussions'))).toBe(false);

		const fields = {
			bug_report: ['observed', 'expected', 'reproduction', 'version', 'environment', 'verification'],
			feature_request: ['problem', 'outcome', 'alternatives', 'compatibility', 'verification'],
			usage_question: ['version', 'goal', 'attempted', 'environment']
		};
		for (const [form, required] of Object.entries(fields)) {
			const { body, name } = parseYaml(read('.github/ISSUE_TEMPLATE/' + form + '.yml'));
			expect(name?.trim(), form).toBeTruthy();
			for (const id of required) {
				expect(body.find(item => item.id === id)?.validations?.required, form + ' needs ' + id).toBe(true);
			}
			const notice = body.filter(item => item.type === 'markdown')
				.map(item => item.attributes.value).join('\n').replace(/<!--[\s\S]*?-->/g, '');
			expect(notice, form).toMatch(/vulnerabilit|security report/i);
			expect(notice, form).toMatch(/private|confidential|security\/advisories/i);
			expect(notice, form).toMatch(/secrets?|sensitive|personal data/i);

			const checks = body.filter(item => item.type === 'checkboxes')
				.flatMap(item => item.attributes.options).filter(option => option.required);
			expect(checks.some(({ label }) => /vulnerabilit|security/i.test(label)
				&& /sensitive|secret|personal data/i.test(label)), form).toBe(true);
			if (form !== 'feature_request') expect(checks.length, form).toBeGreaterThan(1);
		}
	});

	it('references the verification command, changelog and disclosure policy in the pull request template', () => {
		const template = read('.github/pull_request_template.md');
		for (const reference of ['npm run check', 'CHANGELOG.md', 'SECURITY.md']) {
			expect(template).toContain(reference);
		}
	});

	it('maps every verification lane to duration, setup, scope, and explicit exceptions', () => {
		const contributing = read('CONTRIBUTING.md');
		const rows = laneTableRows(contributing);
		for (const lane of [
			'verify:fast',
			'verify:suite',
			'verify:sim',
			'verify:pr',
			'test:e2e',
			'test:coverage'
		]) {
			expect(pkg.scripts[lane], lane).toBeTruthy();
			const row = rows.find((cells) => cells[0] === 'npm run ' + lane);
			expect(row, `${lane} has no row in the lane table`).toBeDefined();
			// Every column carries content, so a row cannot be reduced to its name.
			for (const [index, cell] of row.entries()) {
				expect(cell.trim().length, `${lane} column ${index} is empty`).toBeGreaterThan(0);
			}
		}
	});

	it('routes every path and makes high-risk propagation reviewable without archaeology', () => {
		const owners = read('.github/CODEOWNERS');
		// The catch-all is what actually routes a new path. The explicit
		// families exist to make the high-risk ones visible, and every one of
		// them must still NAME SOMETHING THAT EXISTS - pinning the literal
		// strings could not fail if a family moved, which is the only case
		// worth guarding.
		expect(owners).toMatch(/^\* @lanteanio$/m);
		const entries = owners
			.split('\n')
			.map((line) => line.replace(/#.*$/, '').trim())
			.filter((line) => line !== '' && !line.startsWith('*'))
			.map((line) => line.split(/\s+/)[0]);
		expect(entries.length, 'no explicit CODEOWNERS families').toBeGreaterThanOrEqual(8);
		for (const pattern of entries) {
			const relative = pattern.replace(/^\//, '').replace(/\/$/, '');
			const matches = pattern.includes('*')
				? globSync(relative, { cwd: fileURLToPath(new URL('..', import.meta.url)) })
				: [relative].filter((candidate) => existsSync(fileURLToPath(new URL('../' + candidate, import.meta.url))));
			expect(matches.length, `CODEOWNERS routes ${pattern}, which matches nothing in the tree`).toBeGreaterThan(0);
		}
	});

	it('ships mechanical editor defaults without rewriting contributor files', () => {
		const editor = read('.editorconfig');
		expect(editor).toMatch(/^root = true/m);
		expect(editor).toContain('end_of_line = lf');
		expect(editor).toContain('insert_final_newline = true');
		expect(editor).toContain('trim_trailing_whitespace = true');
		expect(editor).toContain('indent_style = tab');
		expect(editor).toContain('indent_style = space');
	});
});
