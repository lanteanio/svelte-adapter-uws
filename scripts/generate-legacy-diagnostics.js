#!/usr/bin/env node
// Write docs/legacy-diagnostic-prefixes.v1.json from the table parseDiagnostic
// uses for legacy lines. With --check, fail when the file is stale instead.
import { readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { legacyDiagnosticPrefixes } from '../src/runtime/diagnostic.js';

const target = new URL('../docs/legacy-diagnostic-prefixes.v1.json', import.meta.url);
const expected = legacyDiagnosticPrefixes();
if (process.argv.includes('--check')) {
	const actual = JSON.parse(readFileSync(target, 'utf8'));
	if (!isDeepStrictEqual(actual, expected)) {
		console.error(fileURLToPath(target) + ' is stale; run node scripts/generate-legacy-diagnostics.js');
		process.exit(1);
	}
} else writeFileSync(target, JSON.stringify(expected, null, '\t') + '\n');
const { prefixes, families } = expected;
console.log(`legacy-diagnostics: ${prefixes.length} prefixes, ${families.length} families`);
