import MarkdownIt from 'markdown-it';
import { slugify } from './check-links.js';

const markdown = new MarkdownIt({ html: true });

/** Count each H2 section and the introduction, excluding headings inside fences. */
export function readmeSectionSizes(source) {
	source = source.replace(/\r\n?/g, '\n');
	const tokens = markdown.parse(source, {});
	const starts = [{ section: '$preamble', line: 0 }];
	const counts = new Map();
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		if (token.type !== 'heading_open') continue;
		const slug = slugify(tokens[index + 1]?.content ?? '');
		const count = counts.get(slug) ?? 0;
		counts.set(slug, count + 1);
		if (token.tag === 'h2') starts.push({ section: '#' + slug + (count ? '-' + count : ''), line: token.map[0] });
	}
	const lines = source.split('\n').length;
	return starts.map((entry, index) => ({ section: entry.section, maxLines: (starts[index + 1]?.line ?? lines) - entry.line }));
}

export function validateSectionDeclarations(manifest) {
	const declarations = manifest.readmeSections;
	if (!Array.isArray(declarations) || !declarations.length) return ['readmeSections must declare the preamble and every H2 section'];
	const errors = [];
	const seen = new Set();
	for (const entry of declarations) {
		if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
			Object.keys(entry).join(',') !== 'section,maxLines' ||
			typeof entry.section !== 'string' || !/^(?:\$preamble|#[^\s#]+)$/.test(entry.section) ||
			!Number.isInteger(entry.maxLines) || entry.maxLines < 1) {
			errors.push('readmeSections entries require section and positive maxLines');
			continue;
		}
		if (seen.has(entry.section)) errors.push('Duplicate README section budget: ' + entry.section);
		seen.add(entry.section);
	}
	if (!errors.length && manifest.readmeMaxLines > declarations.reduce((sum, entry) => sum + entry.maxLines, 0)) {
		errors.push('The total README limit cannot exceed the sum of section limits');
	}
	return errors;
}

export function validateSectionSizes(manifest, source) {
	const errors = validateSectionDeclarations(manifest);
	if (errors.length) return errors;
	const actual = readmeSectionSizes(source);
	if (actual.map(entry => entry.section).join('\n') !== manifest.readmeSections.map(entry => entry.section).join('\n')) {
		errors.push('readmeSections must name the preamble and every README H2 in document order');
	}
	const budgets = new Map(manifest.readmeSections.map(entry => [entry.section, entry.maxLines]));
	for (const entry of actual) {
		const limit = budgets.get(entry.section);
		if (limit !== undefined && entry.maxLines > limit) errors.push('README section ' + entry.section + ' is ' + entry.maxLines +
			' lines; its budget is ' + limit + '. Move reference detail into docs/ or record an intentional increase for this section.');
	}
	return errors;
}

export function sectionGrowthRecords(baseline, sections) {
	const previous = new Map((baseline.readmeSections ?? []).map(entry => [entry.section, entry.maxLines]));
	return sections.filter(entry => entry.maxLines > (previous.get(entry.section) ?? 0))
		.map(entry => ({ section: entry.section, from: previous.get(entry.section) ?? 0, to: entry.maxLines }));
}

export function validateSectionGrowth(manifest, baseline, added) {
	if (!Array.isArray(manifest.readmeSections)) return ['Committed README section budgets cannot be removed'];
	const errors = [];
	if (manifest.readmeMaxLines > manifest.readmeSections.reduce((sum, entry) => sum + entry.maxLines, 0)) {
		errors.push('The total README limit cannot exceed the sum of section limits');
	}
	const expected = sectionGrowthRecords(baseline, manifest.readmeSections);
	if (added.length !== expected.length || expected.some((entry, index) =>
		entry.section !== added[index]?.section || entry.from !== added[index]?.from || entry.to !== added[index]?.to)) {
		errors.push('Increasing a section limit requires an accepted README growth record naming that section; run --write --accept-readme-growth');
	}
	if (manifest.readmeMaxLines > baseline.readmeMaxLines && expected.length === 0) {
		errors.push('Increasing the total limit requires an accepted README growth record naming the growing section');
	}
	return errors;
}

/** Keep the section and route inventories compact when regenerating the manifest. */
export function formatDocumentationManifest(manifest) {
	const fields = Object.entries(manifest).map(([key, value]) => Array.isArray(value)
		? '\t' + JSON.stringify(key) + ': [' + (value.length ? '\n' + value.map(entry => '\t\t' + JSON.stringify(entry)).join(',\n') + '\n\t' : '') + ']'
		: '\t' + JSON.stringify(key) + ': ' + JSON.stringify(value));
	return '{\n' + fields.join(',\n') + '\n}\n';
}
