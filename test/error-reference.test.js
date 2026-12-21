import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	formatOperationalDiagnostic,
	listenFailureDiagnostic,
	viteHandlerFailureDiagnostic
} from '../src/runtime/utils/operational-diagnostic.js';
import {
	ADAPTER_ERROR_IDS,
	ADAPTER_ERROR_REGISTRY,
	adapterConsoleLine,
	adapterErrorHelpSuffix,
	adapterErrorMessage
} from '../src/runtime/error-registry.js';
import { formatDiagnostic } from '../src/runtime/diagnostic-format.js';
import { TELEMETRY_LEVELS } from '../src/runtime/observability-manifest.js';
import { uwsLoadErrorMessage } from '../src/uws-load-hint.js';
import {
	checkSiblingDocuments,
	findGhostRegistryEntries,
	findUnindexedFailures,
	validateErrorReference,
	releaseDocumentationRef,
	scanEmittedEvents,
	validateErrorRegistry
} from '../scripts/generate-error-reference.js';
import { auditConsoleFailures, auditRuntimeConsoleFailures, staleExclusions } from '../scripts/check-console-index.js';

const read = (relative) => readFileSync(new URL('../' + relative, import.meta.url), 'utf8');
const runtimeEvents = scanEmittedEvents();
const checkDocument = document => validateErrorReference(document, ADAPTER_ERROR_REGISTRY, runtimeEvents);
const byId = new Map(ADAPTER_ERROR_REGISTRY.map((entry) => [entry.id, entry]));

describe('operational error reference', () => {
	it('keeps unique stable ids, anchors, and complete operator fields', () => {
		expect(validateErrorRegistry(ADAPTER_ERROR_REGISTRY)).toEqual([]);
		expect(validateErrorRegistry([
			...ADAPTER_ERROR_REGISTRY,
			{ ...ADAPTER_ERROR_REGISTRY[0] }
		])).toContain('ADAPTER-ERR-LISTEN: duplicate stable id');
		expect(validateErrorRegistry([{
			...ADAPTER_ERROR_REGISTRY[0],
			id: 'ADAPTER-ERR-MISSING-SOURCE',
			anchor: 'adapter-err-missing-source',
			help: 'docs/errors.md#adapter-err-missing-source',
			messagePrefix: 'missing source',
			component: null,
			problemPrefix: null,
			sources: ['src/not-present.js']
		}])).toContain('ADAPTER-ERR-MISSING-SOURCE: missing or out-of-root source: src/not-present.js');
	});

	it('checks runtime identifiers and help links independently of prose', () => {
		const document = read('docs/errors.md');
		expect(checkDocument(document)).toEqual([]);
		const edited = 'Operator notes.\n\n' + document.replace('**Cause:**', '**Why it happens:**');
		expect(checkDocument(edited)).toEqual([]);
		const incomplete = document.replace(/^- \*\*[^*]+\*\* [^\x60\r\n].+$/m, '');
		expect(checkDocument(incomplete)).toContain(ADAPTER_ERROR_REGISTRY[0].id + ': incomplete operator guidance');
		const [first, second] = document.match(/^[-*] \*\*[^*\r\n]+\*\* [^\x60\r\n].*$/gm);
		const duplicate = document.replace(second, first);
		expect(checkDocument(duplicate)).toContain(ADAPTER_ERROR_REGISTRY[0].id + ': incomplete operator guidance');
		const entry = ADAPTER_ERROR_REGISTRY[0];
		expect(checkDocument(document.replace(entry.help, 'invalid')))
			.toContain(entry.id + ': missing help value ' + entry.help);
		expect(checkDocument(document.replace(entry.messagePrefix, 'incorrect')))
			.toContain(entry.id + ': missing or incorrect index code or message prefix');
		expect(releaseDocumentationRef('1.0.0-beta.1')).toBe('dev');
		expect(releaseDocumentationRef('1.0.0')).toBe('main');
	});

	it('keeps ORIGIN_HOST_PIN proxy guidance aligned between registry and docs/errors.md', () => {
		const entry = byId.get(ADAPTER_ERROR_IDS.ORIGIN_HOST_PIN);
		const document = read('docs/errors.md');
		const section = document.split('<a id="' + entry.anchor + '"></a>')[1].split('<a id=')[0];
		expect(section).toContain('- **Next action:** ' + entry.nextAction);
		expect(entry.nextAction).toContain('ORIGIN');
		expect(entry.nextAction).toContain('ADDRESS_HEADER');
		expect(entry.nextAction).toContain('TRUSTED_PROXIES');
		expect(entry.nextAction).toContain('HOST_HEADER');
		expect(entry.nextAction).toContain('refuses every other host name');
		expect(entry.nextAction).toContain('docs/proxies.md');
		expect(entry.nextAction).not.toMatch(/flexible proxy/i);
	});

	it('checks quoted metric names in operator guidance against the signal manifest', () => {
		const entry = byId.get(ADAPTER_ERROR_IDS.EGRESS_EVICTED);
		expect(entry.nextAction).toContain('`egress_window_evicted_total{scope}`');
		const anchor = '<a id="' + entry.anchor + '"></a>';
		const edited = read('docs/errors.md').replace(anchor, anchor + '\n\nWatch `egress_evicted_total{scope}`.');
		expect(checkDocument(edited)).toContain(entry.id + ': unknown metric reference: egress_evicted_total');
		for (const field of ['cause', 'consequence', 'automaticRecovery', 'nextAction']) {
			const changed = { ...entry, [field]: 'Watch `egress_evicted_total{scope}`.' };
			expect(validateErrorRegistry([changed])).toContain(entry.id + ': unknown metric reference: egress_evicted_total');
		}
		expect(validateErrorRegistry([{ ...entry, nextAction: 'Watch `egress_refused_total`.' }])).toEqual([]);
		expect(validateErrorRegistry([{ ...entry, nextAction: 'Check the `client_id` field.' }])).toEqual([]);
	});

	it('binds operational and native message prefixes to emitted text', () => {
		const listen = formatOperationalDiagnostic(listenFailureDiagnostic('127.0.0.1', 3000));
		expect(listen.startsWith(byId.get(ADAPTER_ERROR_IDS.LISTEN).messagePrefix)).toBe(true);
		expect(listen).toContain('[' + ADAPTER_ERROR_IDS.LISTEN + ']');
		const viteLoad = formatOperationalDiagnostic(viteHandlerFailureDiagnostic({
			phase: 'load', source: 'src/hooks.ws.js', host: '127.0.0.1', port: 5173, error: new Error('bad import')
		}));
		expect(viteLoad.startsWith(byId.get(ADAPTER_ERROR_IDS.VITE_LOAD).messagePrefix)).toBe(true);
		// The console help route renders the entry's absolute link when one is
		// declared; only link-less entries render the package-local doc route.
		const viteLoadEntry = byId.get(ADAPTER_ERROR_IDS.VITE_LOAD);
		expect(viteLoad).toContain(' See: ' + (viteLoadEntry.link ?? viteLoadEntry.help));
		expect(formatOperationalDiagnostic(viteHandlerFailureDiagnostic({
			phase: 'reload', source: 'src/hooks.ws.js', host: '127.0.0.1', port: 5173, error: new Error('bad import')
		})).startsWith(byId.get(ADAPTER_ERROR_IDS.VITE_RELOAD).messagePrefix)).toBe(true);
		expect(uwsLoadErrorMessage(undefined, new Error('wrong ABI'))
			.startsWith(byId.get(ADAPTER_ERROR_IDS.NATIVE_LOAD).messagePrefix)).toBe(true);
		expect(uwsLoadErrorMessage(undefined, new Error('wrong ABI'))).toContain(ADAPTER_ERROR_IDS.NATIVE_LOAD);
	});

	it('derives the emitted event inventory from the runtime source', () => {
		const scan = runtimeEvents;
		const names = scan.events.map((record) => record.event);
		expect(new Set(names).size).toBe(names.length);
		for (const expected of [
			'runtime.ssr.failed',
			'runtime.websocket-upgrade.failed',
			'runtime.authenticate.failed',
			'runtime.relay-gap.detected',
			'operational.sink.failed',
			'invariant.violated',
			'pressure.runaway-publisher',
			'pressure.topic-registry-high',
			'pressure.listener-failed',
			'pressure.publish-rate-listener-failed'
		]) expect(names).toContain(expected);
		for (const record of scan.events) {
			expect(record.sources.length).toBeGreaterThan(0);
			for (const source of record.sources) expect(source).toMatch(/^src\//);
		}
		expect(scan.idKeyReferences.has('LISTEN')).toBe(true);
		expect(scan.idKeyReferences.has('REQUEST_TIMEOUT')).toBe(true);
	});

	it('detects an emitted event missing from the reference', () => {
		const scan = runtimeEvents;
		const grown = {
			idKeyReferences: scan.idKeyReferences,
			// Informational on purpose: a failure severity would be caught by the
			// coverage gate instead, which is a different rule with its own test.
			events: [...scan.events, {
				event: 'zz-added.diagnostic.emitted',
				components: ['runtime.zz-added'],
				severities: ['debug'],
				sources: ['src/runtime/handler.js']
			}]
		};
		expect(validateErrorReference(read('docs/errors.md'), ADAPTER_ERROR_REGISTRY, grown))
			.toContain('zz-added.diagnostic.emitted: missing or incorrect informational event');
	});

	it('rejects ghost registry entries whose event nothing emits', () => {
		expect(findGhostRegistryEntries(ADAPTER_ERROR_REGISTRY, runtimeEvents)).toEqual([]);
		const ghost = {
			...ADAPTER_ERROR_REGISTRY[0],
			id: 'ADAPTER-ERR-GHOST',
			anchor: 'adapter-err-ghost',
			help: 'docs/errors.md#adapter-err-ghost',
			messagePrefix: 'ghost prefix',
			component: null,
			problemPrefix: null,
			event: 'ghost.never-emitted',
			sources: ['src/runtime/diagnostic.js']
		};
		const failures = findGhostRegistryEntries([ghost], runtimeEvents);
		expect(failures.length).toBe(1);
		expect(failures[0]).toContain('ADAPTER-ERR-GHOST');
		expect(failures[0]).toContain('ghost.never-emitted');
		expect(validateErrorReference('', [ghost], runtimeEvents)).toContain(failures[0]);
	});

	it('soft-checks sibling error documents only when a checkout exists', () => {
		const parent = mkdtempSync(join(tmpdir(), 'sibling-errors-'));
		try {
			expect(checkSiblingDocuments(parent)).toEqual([]);
			mkdirSync(join(parent, 'svelte-realtime'));
			const failures = checkSiblingDocuments(parent);
			expect(failures.length).toBe(1);
			expect(failures[0]).toContain('svelte-realtime');
			expect(failures[0]).toContain('docs/errors.md');
			expect(failures[0]).toContain('SIBLING_ERROR_DOCUMENTS');
			mkdirSync(join(parent, 'svelte-realtime', 'docs'));
			writeFileSync(join(parent, 'svelte-realtime', 'docs', 'errors.md'), '# errors\n');
			expect(checkSiblingDocuments(parent)).toEqual([]);
		} finally {
			rmSync(parent, { recursive: true, force: true });
		}
	});

	it('binds request rejection messages to the registry in production and Vite', () => {
		for (const source of byId.get(ADAPTER_ERROR_IDS.REQUEST_TIMEOUT).sources) {
			expect(read(source)).toContain('ADAPTER_ERROR_IDS.REQUEST_TIMEOUT');
		}
		for (const source of byId.get(ADAPTER_ERROR_IDS.REQUEST_CLOSED).sources) {
			expect(read(source)).toContain('ADAPTER_ERROR_IDS.REQUEST_CLOSED');
		}
		const message = adapterErrorMessage(ADAPTER_ERROR_IDS.REQUEST_TIMEOUT);
		expect(message.startsWith(byId.get(ADAPTER_ERROR_IDS.REQUEST_TIMEOUT).messagePrefix)).toBe(true);
		expect(message).toContain('[' + ADAPTER_ERROR_IDS.REQUEST_TIMEOUT + ']');
		// Consumer-visible text carries the ABSOLUTE short link - a console
		// cannot resolve a repository-relative route.
		expect(message).toContain(byId.get(ADAPTER_ERROR_IDS.REQUEST_TIMEOUT).link);
		expect(byId.get(ADAPTER_ERROR_IDS.REQUEST_TIMEOUT).link).toMatch(/^https:\/\/svti\.me\//);
	});

	// The short link exists because adapterErrorMessage/adapterErrorProblem append
	// it to text a console prints, and a console cannot resolve a repo-relative
	// route. Entries emitted through emitOperationalEvent append no suffix, so a
	// short link there would be an unredeemed promise to a route nobody serves.
	// Console entries sit between: their line IS printed to a console, so a link
	// is welcome where one is served, but never required and never a repo path.
	it('gives runtime-rendered entries an absolute short link and the rest none', () => {
		const rendered = new Set(['thrown', 'composed']);
		for (const entry of byId.values()) {
			if (rendered.has(entry.emission)) {
				expect(entry.link, entry.id).toMatch(/^https:\/\/svti\.me\/[a-z0-9-]+$/);
				expect(adapterErrorHelpSuffix(entry.id)).toContain(entry.link);
			} else if (entry.emission === 'console') {
				if (entry.link !== undefined) {
					expect(entry.link, entry.id).toMatch(/^https:\/\/svti\.me\/[a-z0-9-]+$/);
					expect(adapterConsoleLine(entry.id)).toContain(' See: ' + entry.link);
				} else {
					// No repo-relative route on a console line: the stable ID is
					// the search key the reference is built around.
					expect(adapterConsoleLine(entry.id)).not.toContain(entry.help);
				}
			} else {
				expect(entry.link, entry.id + ' is not rendered into runtime text').toBeUndefined();
				expect(adapterErrorHelpSuffix(entry.id)).toContain(entry.help);
			}
		}
	});

	// Console lines are printed THROUGH the registry, so the emitted bytes and
	// the indexed prefix cannot diverge: the line starts with the documented
	// prefix, carries the stable ID tag, and every declared source actually
	// references the entry's key (the same binding request errors use).
	it('binds console-emitted failure lines to the registry at their call sites', () => {
		const consoleEntries = ADAPTER_ERROR_REGISTRY.filter((entry) => entry.emission === 'console');
		expect(consoleEntries.length).toBeGreaterThanOrEqual(10);
		const keyById = new Map(Object.entries(ADAPTER_ERROR_IDS).map(([key, value]) => [value, key]));
		for (const entry of consoleEntries) {
			const line = adapterConsoleLine(entry.id, 'DETAIL');
			expect(line.startsWith(entry.messagePrefix), entry.id).toBe(true);
			expect(line).toContain('DETAIL [' + entry.id + ']');
			for (const source of entry.sources) {
				expect(read(source), entry.id + ' key referenced in ' + source)
					.toContain('ADAPTER_ERROR_IDS.' + keyById.get(entry.id));
			}
		}
		// The helper refuses ids whose line it does not own, so a diagnostic
		// entry cannot borrow the console shape by accident.
		expect(() => adapterConsoleLine(ADAPTER_ERROR_IDS.LISTEN)).toThrow(/not console-emitted/);
	});

	// The strongest binding available: build the line the runtime would actually
	// print and require the documented prefix to be its beginning. A prefix that
	// only agrees with itself would survive any drift in the diagnostic format.
	it('documents a prefix that real emitted text actually starts with', () => {
		const emitted = ADAPTER_ERROR_REGISTRY.filter((entry) => entry.emission === 'direct');
		expect(emitted.length).toBeGreaterThan(20);
		for (const entry of emitted) {
			const line = formatDiagnostic({
				source: 'svelte-adapter-uws',
				component: entry.component,
				event: entry.event,
				severity: entry.severity,
				message: entry.problemPrefix
			});
			expect(line.startsWith(entry.messagePrefix), entry.id + ': ' + line).toBe(true);
		}
		// The head shape stops before the varying severity, so it is a prefix of
		// the same line at whichever severity the call site chose.
		const head = ADAPTER_ERROR_REGISTRY.find((entry) => entry.emission === 'head');
		for (const severity of ['error', 'warn', 'fatal']) {
			const line = formatDiagnostic({
				source: 'svelte-adapter-uws',
				component: head.component,
				event: head.event,
				severity,
				message: 'some.category'
			});
			expect(line.startsWith(head.messagePrefix), severity).toBe(true);
		}
	});

	// Round-tripping the real emission sites. A bare substring search is not
	// enough: the same message literal can sit next to a DIFFERENT event, so a
	// borrowed message passes it. Parse the emission block that declares this
	// event and compare the message, component and severity it actually carries.
	it('keeps every indexed entry equal to its own emission block', () => {
		const blockFor = (source, event) => {
			const lines = read(source).split(/\r?\n/);
			const at = lines.findIndex((line) => new RegExp("event: '" + event.replace(/\./g, '\\.') + "'").test(line));
			if (at === -1) return null;
			const field = (name) => {
				for (let i = Math.max(0, at - 8); i <= Math.min(lines.length - 1, at + 8); i++) {
					const match = new RegExp('^\\s*' + name + ": '(.*)',?$").exec(lines[i]);
					if (match) return match[1];
				}
				return null;
			};
			return { message: field('message'), component: field('component'), severity: field('severity') };
		};
		// An emission may instead derive every field from the registry entry
		// itself (`const X = adapterErrorDefinition(ADAPTER_ERROR_IDS.KEY)`
		// then `event: X.event` etc.). Drift is then impossible by
		// construction, so the check here is binding-consistency: the one
		// emission block must draw event, component, severity, AND message
		// from that same binding - not a value echo, which would be circular.
		const derivedBlockFor = (source, entry) => {
			const src = read(source);
			const bindings = src.matchAll(/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*adapterErrorDefinition\(ADAPTER_ERROR_IDS\.([A-Z0-9_]+)\)/g);
			const bind = Array.from(bindings).find((candidate) => ADAPTER_ERROR_IDS[candidate[2]] === entry.id);
			if (!bind) return null;
			const x = bind[1];
			const lines = src.split(/\r?\n/);
			const at = lines.findIndex((line) => line.includes('event: ' + x + '.event'));
			if (at === -1) return null;
			const near = lines.slice(Math.max(0, at - 8), at + 9).join('\n');
			if (!near.includes('component: ' + x + '.component') ||
				!near.includes('severity: ' + x + '.severity') ||
				!near.includes('message: ' + x + '.problemPrefix')) return null;
			return { message: entry.problemPrefix, component: entry.component, severity: entry.severity };
		};
		let checked = 0;
		for (const entry of ADAPTER_ERROR_REGISTRY) {
			if (entry.emission !== 'direct') continue;
			const block = entry.sources.map((source) => blockFor(source, entry.event) ?? derivedBlockFor(source, entry)).find(Boolean);
			expect(block, entry.id + ': no declared source emits this event').toBeTruthy();
			expect(block.message, entry.id + ' message').toBe(entry.problemPrefix);
			expect(block.component, entry.id + ' component').toBe(entry.component);
			expect(block.severity, entry.id + ' severity').toBe(entry.severity);
			checked++;
		}
		expect(checked).toBeGreaterThan(20);
	});

	// A severity outside TELEMETRY_LEVELS does not degrade: createDiagnostic
	// rejects the record and emitOperationalEvent discards it, leaving only a
	// fixed "invalid record shape" console line that names the event and carries
	// none of its message or attributes - and no sink delivery at all.
	// `cluster-relay.frame-refused` shipped as 'warning', so the one signal for
	// a silent cross-worker publish split arrived with its content stripped.
	it('emits every indexed severity as a real telemetry level', () => {
		const levels = new Set(TELEMETRY_LEVELS);
		for (const entry of ADAPTER_ERROR_REGISTRY) {
			if (entry.severity === null) continue;
			expect(levels.has(entry.severity), entry.id + ' declares severity ' + entry.severity).toBe(true);
		}
		// The source, not just the registry: a literal the runtime passes to an
		// emission is what decides whether the event survives.
		const offenders = [];
		for (const file of new Set(ADAPTER_ERROR_REGISTRY.flatMap((entry) => entry.sources))) {
			read(file).split(/\r?\n/).forEach((line, index) => {
				const match = /^\s*severity: '([a-z]+)'/.exec(line);
				if (match && !levels.has(match[1])) offenders.push(file + ':' + (index + 1) + ' -> ' + match[1]);
			});
		}
		expect(offenders, 'these emissions would be dropped, not downgraded').toEqual([]);
	});

	it('actually delivers a warn-severity relay diagnostic to a sink', async () => {
		const { emitOperationalEvent, setOperationalEventSink } = await import('../src/runtime/diagnostic.js');
		const entry = byId.get(ADAPTER_ERROR_IDS.RELAY_FRAME_REFUSED);
		const seen = [];
		setOperationalEventSink((record) => seen.push(record));
		try {
			emitOperationalEvent({
				source: 'svelte-adapter-uws',
				component: entry.component,
				event: entry.event,
				severity: entry.severity,
				dataClass: 'pseudonymous',
				message: entry.problemPrefix,
				attributes: {}
			});
		} finally {
			setOperationalEventSink(null);
		}
		expect(seen.map((record) => record.event)).toEqual([entry.event]);
		expect(seen[0].severity).toBe(entry.severity);
	});

	describe('coverage gate', () => {
		const informational = (event) => ({
			event, components: ['runtime.zz'], severities: ['debug'], sources: ['src/runtime/handler.js']
		});
		const failing = (event, severities) => ({
			event, components: ['runtime.zz'], severities, sources: ['src/runtime/handler.js']
		});

		it('passes on the real tree', () => {
			expect(findUnindexedFailures(runtimeEvents)).toEqual([]);
		});

		it('refuses a new failure event that has no registry entry', () => {
			const scan = { idKeyReferences: new Set(), events: [failing('zz.broke', ['error'])] };
			const [message] = findUnindexedFailures(scan, ADAPTER_ERROR_REGISTRY);
			expect(message).toContain('zz.broke');
			expect(message).toContain('no entry in ADAPTER_ERROR_REGISTRY');
			expect(validateErrorReference('', ADAPTER_ERROR_REGISTRY, scan)).toContain(message);
		});

		it('exempts an informational event by severity, not by name', () => {
			const name = 'zz.notice';
			expect(findUnindexedFailures({ idKeyReferences: new Set(), events: [informational(name)] })).toEqual([]);
			// Same name, promoted: the exemption follows the severity it is
			// emitted at, so it cannot be inherited by a later failure.
			expect(findUnindexedFailures({ idKeyReferences: new Set(), events: [failing(name, ['warn'])] }))
				.toHaveLength(1);
		});

		it('treats every failure spelling and an unreadable severity as failures', () => {
			for (const severities of [['error'], ['fatal'], ['warn'], ['warning'], [], ['debug', 'error']]) {
				expect(findUnindexedFailures({ idKeyReferences: new Set(), events: [failing('zz.x', severities)] }),
					JSON.stringify(severities)).toHaveLength(1);
			}
		});
	});

	// The coverage gate above starts from the EVENTS the runtime emits, so it
	// can only ever see failures that enter the diagnostic pipeline. A plain
	// console.error emits no event, references no id, and was invisible to it -
	// which is how consequential failures (a shutdown hook that threw, metrics
	// disabling themselves, a message hook closing a client with 1011) printed
	// text no search of this document could resolve. That gap is closed from
	// the call sites instead.
	describe('console call-site gate', () => {
		it('accounts for every console failure in the shipped runtime', async () => {
			const { failures, indexed, modules } = await auditRuntimeConsoleFailures();
			expect(failures).toEqual([]);
			// A tree that stopped being scanned would also report no failures.
			expect(modules).toBeGreaterThan(50);
			expect(indexed).toBeGreaterThan(0);
		});

		it('refuses a new console failure that is neither indexed nor recorded', () => {
			const source = "console.error('[ws] the widget lane collapsed:', err);\n";
			const { failures } = auditConsoleFailures(source, 'utils/widget.js', new Map());
			expect(failures).toHaveLength(1);
			expect(failures[0]).toContain('utils/widget.js:1');
			expect(failures[0]).toContain('the widget lane collapsed');
		});

		it('accepts a line printed through the registry, and one recorded with a reason', () => {
			const indexedSource = "console.error(adapterConsoleLine(ADAPTER_ERROR_IDS.DIAGNOSTIC_RENDER_COLLAPSE, event));\n";
			// At the file the entry declares as a source - the gate refuses the
			// same call anywhere the entry does not name.
			const result = auditConsoleFailures(indexedSource, 'runtime/diagnostic.js', new Map());
			expect(result.failures).toEqual([]);
			expect(result.indexed).toBe(1);

			const recorded = new Map([['utils/widget.js::[ws] the widget lane collapsed:', 'narrates an indexed failure']]);
			const raw = "console.error('[ws] the widget lane collapsed:', err);\n";
			expect(auditConsoleFailures(raw, 'utils/widget.js', recorded).failures).toEqual([]);
		});

		// The call SHAPE is not the contract - the id is. `adapterConsoleLine`
		// throws on an id it cannot resolve, and it is called from inside catch
		// blocks, so a dangling id replaces the failure being reported with a
		// TypeError that also skips whatever recovery the catch was performing.
		it('refuses an adapterConsoleLine call whose id is not a console entry', () => {
			const dangling = "console.error(adapterConsoleLine(ADAPTER_ERROR_IDS.WIDGET), err);\n";
			const { failures } = auditConsoleFailures(dangling, 'utils/widget.js', new Map());
			expect(failures).toHaveLength(1);
			expect(failures[0]).toContain('not a registry entry');

			// A real id whose emission is not `console` is refused the same way,
			// because adapterConsoleLine refuses it at runtime too.
			const thrownEntry = ADAPTER_ERROR_REGISTRY.find((entry) => entry.emission !== 'console');
			const key = Object.keys(ADAPTER_ERROR_IDS).find((name) => ADAPTER_ERROR_IDS[name] === thrownEntry.id);
			const wrongEmission = `console.error(adapterConsoleLine(ADAPTER_ERROR_IDS.${key}), err);\n`;
			expect(auditConsoleFailures(wrongEmission, 'utils/widget.js', new Map()).failures[0])
				.toContain('rather than "console"');
		});

		// A warn-level line indexed as an error misfiles wherever severity
		// routes, and the reference then describes it at the wrong urgency.
		it('refuses a console method that disagrees with the entry severity', () => {
			const errorEntry = ADAPTER_ERROR_REGISTRY.find((entry) => entry.emission === 'console' && entry.severity === 'error');
			const key = Object.keys(ADAPTER_ERROR_IDS).find((name) => ADAPTER_ERROR_IDS[name] === errorEntry.id);
			const source = `console.warn(adapterConsoleLine(ADAPTER_ERROR_IDS.${key}));\n`;
			const { failures } = auditConsoleFailures(source, 'utils/widget.js', new Map());
			expect(failures).toHaveLength(1);
			expect(failures[0]).toContain('severity');
		});

		// Every printer spelling the header claims to follow, and the two
		// object-access forms, which no file in the tree currently uses - so
		// without this they were assertions about code nobody had run.
		it('follows every console spelling and binding the header claims', () => {
			const emit = "('[ws] the widget lane collapsed:', err);";
			for (const source of [
				`console.error${emit}`,
				`console['error']${emit}`,
				`globalThis.console.error${emit}`,
				`globalThis['console'].error${emit}`,
				`const fail = console.error.bind(console);\nfail${emit}`,
				`const { error: fail } = console;\nfail${emit}`,
				`const c = console;\nc.error${emit}`,
				`let fail;\nfail = console.warn;\nfail${emit}`
			]) {
				const { failures } = auditConsoleFailures(source, 'utils/widget.js', new Map());
				expect(failures, source).toHaveLength(1);
			}
			// console.log is not a failure and must not be conscripted.
			expect(auditConsoleFailures(`console.log${emit}`, 'utils/widget.js', new Map()).failures).toEqual([]);
		});

		// An entry is checked against the call sites it names, and the prose is
		// written per site - so a site the entry does not name is one nobody
		// checked the prose against.
		it('refuses a call site the entry does not declare as a source', () => {
			const consoleEntry = ADAPTER_ERROR_REGISTRY.find((entry) => entry.emission === 'console');
			const key = Object.keys(ADAPTER_ERROR_IDS).find((name) => ADAPTER_ERROR_IDS[name] === consoleEntry.id);
			const source = `console.${consoleEntry.severity === 'warn' ? 'warn' : 'error'}(adapterConsoleLine(ADAPTER_ERROR_IDS.${key}));\n`;
			const { failures } = auditConsoleFailures(source, 'runtime/somewhere-else.js', new Map());
			expect(failures).toHaveLength(1);
			expect(failures[0]).toContain('sources do not name this file');
			// And it passes at a site the entry does declare.
			const declared = consoleEntry.sources[0].replace(/^src\//, '');
			expect(auditConsoleFailures(source, declared, new Map()).failures).toEqual([]);
		});

		it('reports an exclusion that no longer names a file', () => {
			expect(staleExclusions()).toEqual([]);
		});

		// Writing to the stream directly skips every classification above.
		it('refuses a failure written straight to stderr', () => {
			const { failures } = auditConsoleFailures("process.stderr.write('[ws] the lane collapsed\\n');\n", 'utils/widget.js', new Map());
			expect(failures).toHaveLength(1);
			expect(failures[0]).toContain('bypasses the console index');
		});

		// The decision is keyed on the text an operator would search for, so
		// rewording the line asks for the decision again instead of inheriting
		// one made about different words.
		it('does not let a reworded line inherit an earlier decision', () => {
			const recorded = new Map([['utils/widget.js::[ws] the widget lane collapsed:', 'narrates an indexed failure']]);
			const reworded = "console.error('[ws] the widget lane failed:', err);\n";
			expect(auditConsoleFailures(reworded, 'utils/widget.js', recorded).failures).toHaveLength(1);
		});

		it('refuses a line with no invariant text of its own', () => {
			for (const source of [
				"console.warn('[ws] ' + detail);\n",
				'console.error(`[svelte-adapter-uws] ${prefix}`);\n'
			]) {
				const { failures } = auditConsoleFailures(source, 'utils/widget.js', new Map());
				expect(failures, source).toHaveLength(1);
				expect(failures[0]).toContain('no invariant text');
			}
			// An interpolation in the MIDDLE is fine: the words around it are
			// what an operator searches for, and they are what the key carries.
			const interpolated = 'console.error(`[ws] the widget lane collapsed after ${ms}ms`);\n';
			const key = 'utils/widget.js::[ws] the widget lane collapsed after {}ms';
			expect(auditConsoleFailures(interpolated, 'utils/widget.js', new Map([[key, 'recorded']])).failures).toEqual([]);

			// EVERY leading tag is stripped, not just the first - otherwise a
			// second family tag reads as the line's own invariant words.
			const twoTags = "console.warn('[svelte-adapter-uws] [tls] ' + detail);\n";
			expect(auditConsoleFailures(twoTags, 'utils/widget.js', new Map()).failures[0]).toContain('no invariant text');
		});

		// The key normalises whitespace runs, so it is not collision-proof and
		// the check that catches one is load-bearing rather than belt-and-braces.
		it('refuses two lines whose keys collide through whitespace', () => {
			const source = "console.error('[ws] the widget lane\\n collapsed:', a);\nconsole.error('[ws] the widget lane collapsed:', b);\n";
			const recorded = new Map([['utils/widget.js::[ws] the widget lane collapsed:', 'judged once']]);
			const { failures } = auditConsoleFailures(source, 'utils/widget.js', recorded);
			expect(failures).toHaveLength(1);
			expect(failures[0]).toContain('the same key');
		});

		// A printer taken as an injectable default is still console.error. The
		// relay spill policy takes exactly that shape so a test can capture its
		// output, and its quarantine line was invisible to a walk that only
		// recognised `console.error(...)` spelled literally.
		it('sees a console printer bound under another name', () => {
			const emit = "log('[primary] the relay lane collapsed:', err);";
			for (const source of [
				`const { log = console.error } = options;\n${emit}\n`,
				`const log = console.error;\n${emit}\n`,
				`function report(log = console.warn) {\n\t${emit}\n}\n`
			]) {
				const { failures } = auditConsoleFailures(source, 'relay.js', new Map());
				expect(failures, source).toHaveLength(1);
				expect(failures[0]).toContain('alias');
			}
		});

		it('locates calls before their printer binding with mixed line endings', () => {
			const source = 'let report;\r\nreport("[ws] the widget lane collapsed:");\u2028const c = console;\nreport = c.error;';
			const { failures } = auditConsoleFailures(source, 'utils/widget.js', new Map());
			expect(failures).toHaveLength(1);
			expect(failures[0]).toContain('utils/widget.js:2: report() (console.error alias)');
		});

		it('reports an allowlist entry that no longer matches anything', async () => {
			const stale = new Map([['utils/gone.js::[ws] a line that was deleted:', 'no longer emitted']]);
			const { failures } = await auditRuntimeConsoleFailures(stale);
			expect(failures.some((f) => f.includes('stale UNINDEXED entry'))).toBe(true);
		});

		// console.log and friends are not failures, and the gate must not
		// conscript them - an informational line has nothing to index.
		it('leaves informational console output alone', () => {
			const source = "console.log('[ws] listening on ' + port);\nconsole.info('[ws] ready');\n";
			const { failures } = auditConsoleFailures(source, 'utils/widget.js', new Map());
			expect(failures).toEqual([]);
		});
	});

	describe('emission shapes', () => {
		const entryFor = (emission) => ADAPTER_ERROR_REGISTRY.find((entry) => entry.emission === emission);

		it('rejects a prefix that does not match its declared shape', () => {
			for (const emission of ['composed', 'direct', 'head']) {
				const entry = { ...entryFor(emission), messagePrefix: 'not the real line' };
				expect(validateErrorRegistry([entry]).join('\n'), emission).toContain('prefix does not');
			}
		});

		it('rejects a composed entry at a warning severity', () => {
			const entry = { ...entryFor('composed'), severity: 'warn' };
			expect(validateErrorRegistry([entry]).join('\n')).toContain('composed entry is fatal or error');
		});

		it('rejects an unknown emission', () => {
			const entry = { ...entryFor('direct'), emission: 'telepathy' };
			expect(validateErrorRegistry([entry]).join('\n')).toContain('unknown emission');
		});

		it('rejects a console entry that claims the diagnostic head or a component', () => {
			const base = entryFor('console');
			expect(validateErrorRegistry([{
				...base,
				messagePrefix: '[lantean/diagnostic source=svelte-adapter-uws component=zz event=zz severity=error] zz'
			}]).join('\n')).toContain('must not claim the diagnostic line head');
			expect(validateErrorRegistry([{ ...base, component: 'runtime.zz' }]).join('\n'))
				.toContain('carries no component or problemPrefix');
			expect(validateErrorRegistry([{ ...base, severity: 'debug' }]).join('\n'))
				.toContain('invalid operational severity');
			// The attribution gate admits adapterConsoleLine output because the
			// registry proves the family tag; an untagged prefix must not pass.
			expect(validateErrorRegistry([{ ...base, messagePrefix: 'certificate watch failed' }]).join('\n'))
				.toContain('must open with an owned family tag');
		});
	});
});
