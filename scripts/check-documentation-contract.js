#!/usr/bin/env node
/** Check the links and owners readers see in the README navigation table. */
import { isScriptEntry } from './script-entry.js';
import { readFileSync } from 'node:fs';
import MarkdownIt from 'markdown-it';
import { parseFragment } from 'parse5';
import { uwsInstallSpec } from '../src/uws-load-hint.js';
import { uwsRefFromSpec } from './check-compatibility.js';
import { anchorsOf, checkLink } from './check-links.js';

const markdown = new MarkdownIt({ html: true });
const site = 'svelte-realtime.dev';
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

function text(node) {
	return node.value ?? (node.childNodes || []).map(text).join('');
}

function between(nodes, name) {
	const markers = nodes.flatMap((node, index) => {
		if (node.nodeName !== '#comment') return [];
		const marker = node.data.trim();
		return marker === name + ':start' || marker === name + ':end' ? [{ marker, index }] : [];
	});
	if (markers.length !== 2 || markers[0].marker !== name + ':start' || markers[1].marker !== name + ':end') {
		return [];
	}
	return nodes.slice(markers[0].index + 1, markers[1].index);
}

function siteRoute(target) {
	try {
		const url = new URL(target);
		return /^https:\/\//i.test(target) && url.origin === 'https://' + site &&
			!url.username && !url.password && !url.search && !url.hash;
	} catch {
		return false;
	}
}

export function validateReadme(readme, metadata = pkg) {
	const errors = [];
	const nodes = parseFragment(markdown.render(readme)).childNodes;
	const ref = uwsRefFromSpec(uwsInstallSpec(metadata));
	const compatibility = between(nodes, 'compatibility').map(text).join(' ');
	const versions = [...compatibility.matchAll(/\b(?:uWebSockets\.js|uWS)\s+(v\d+\.\d+\.\d+)\b/g)];
	if (!ref || !versions.some(match => match[1] === ref)) {
		errors.push('README compatibility information must name the uWebSockets.js release from package.json: ' + ref);
	}

	const tables = between(nodes, 'documentation-paths').filter(node => node.tagName === 'table');
	const body = tables[0]?.childNodes.find(node => node.tagName === 'tbody');
	const rows = body?.childNodes.filter(node => node.tagName === 'tr');
	if (tables.length !== 1 || !rows?.length) {
		return [...errors, 'Expected one documentation paths table with links in README.md'];
	}
	const docs = new Map([['README.md', { anchors: anchorsOf(readme) }]]);
	for (const row of rows) {
		const cells = row.childNodes.filter(node => node.tagName === 'td');
		const links = cells.at(-2)?.childNodes.filter(node => node.tagName === 'a');
		const target = links?.[0]?.attrs.find(attribute => attribute.name === 'href')?.value;
		if (links?.length !== 1 || !target || !text(links[0]).trim()) {
			errors.push('Missing documentation link in row: ' + text(row).trim());
			continue;
		}
		const local = target.startsWith('#');
		// check-links resolves relative routes against the packaged files.
		if (target.startsWith('./')) continue;
		const owner = local ? 'README.md' : site;
		if (text(cells.at(-1)).trim() !== owner) errors.push(target + ' must be owned by ' + owner);
		if (local) {
			const error = checkLink('README.md', target, docs);
			if (error) errors.push(error);
		} else if (!siteRoute(target)) {
			errors.push('Expected an HTTPS documentation route on ' + site + ': ' + target);
		}
	}
	return errors;
}

if (isScriptEntry(import.meta.url)) {
	const errors = validateReadme(readFileSync(new URL('../README.md', import.meta.url), 'utf8'));
	if (errors.length) {
		console.error(errors.join('\n'));
		process.exitCode = 1;
	} else {
		console.log('check-documentation-contract: README routes, owners and native version agree.');
	}
}
