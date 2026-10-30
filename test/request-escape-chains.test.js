// The SSR, authenticate and admin lanes end their promise chains in a handler
// that closes, releases and records a rejection that escaped the lane
// (settleEscapedRequest; its behaviour on a real uWS response is pinned in
// test/request-escape-real.test.js). Every failure a lane can answer is
// answered inside it, so no request reachable today drives a rejection that
// far: these pins are what keeps a chain from going back to a bare finally().

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { describe, it } from 'vitest';
import { expectStatement, expectStatementCount } from './helpers/source-pins.js';

const ROOT = path.dirname(fileURLToPath(new URL('../package.json', import.meta.url)));
const read = (file) => readFileSync(path.join(ROOT, file), 'utf8');

describe('request lane chains end in the escape handler', () => {
	it('the SSR lane', () => {
		const source = read('src/runtime/handler/request.js');
		expectStatement(source, "const escaped = (error) => settleEscapedRequest(res, state, 'ssr.request-escaped', error, done);", 'the SSR escape handler');
		expectStatement(source, 'handleSSR(res, METHOD, url, headers, remoteAddress, state, directAddress).then(done, escaped);', 'the SSR chain tail');
	});

	it('the authenticate lane', () => {
		const source = read('src/runtime/handler.js');
		expectStatement(source, "const escaped = (error) => settleEscapedRequest(res, state, 'authenticate.request-escaped', error, done);", 'the authenticate escape handler');
		expectStatement(source, 'answer(null).then(done, escaped);', 'the untraced authenticate chain tail');
		expectStatementCount(source, '}, (span) => answer(span).then(done, escaped));', 1, 'the traced authenticate chain tail');
	});

	it('the admin lane, traced or not', () => {
		const source = read('src/runtime/handler/admin.js');
		expectStatement(source, "const escaped = (error) => settleEscapedRequest(res, state, 'admin.request-escaped', error, done);", 'the admin escape handler');
		expectStatement(source, 'void runAdminHandler(request, res, state, null, headOnly).then(done, escaped);', 'the untraced admin chain tail');
		expectStatementCount(source, '}, (span) => runAdminHandler(request, res, state, span, headOnly).then(done, escaped));', 1, 'the traced admin chain tail');
	});
});
