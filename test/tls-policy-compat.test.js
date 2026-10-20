import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:tls';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { findOpenssl } from './helpers/openssl.js';

// The compatibility policy end to end. The aead policy has its own suite
// (tls-policy.test.js); SSL_CIPHER_POLICY is read at module eval, so this one
// boots its own fixture variant. Each legacy suite below is refused under
// aead, so a call site that drops the policy - the boot context or the SNI
// context a renewal installs - fails here.
const openssl = findOpenssl();
if (!openssl && (process.env.REQUIRE_UWS === '1' || process.env.CI === 'true')) {
	throw new Error('TLS policy verification requires openssl for local certificate fixtures');
}
const legacy = {
	rsa: ['ECDHE-RSA-AES128-SHA', 'AES128-SHA'],
	ec: ['ECDHE-ECDSA-AES128-SHA']
};

function handshake(port, version, cipher, servername) {
	return new Promise((resolve, reject) => {
		const socket = connect({
			host: '127.0.0.1', port, servername, rejectUnauthorized: false,
			minVersion: version, maxVersion: version,
			ciphers: version === 'TLSv1.3' ? cipher : `${cipher}:@SECLEVEL=0`
		});
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new Error('TLS handshake timed out'));
		}, 3000);
		socket.once('secureConnect', () => {
			clearTimeout(timer);
			const result = { accepted: true, protocol: socket.getProtocol(), cipher: socket.getCipher().name, fingerprint: socket.getPeerCertificate().fingerprint256 };
			socket.destroy();
			resolve(result);
		});
		socket.once('error', (error) => {
			clearTimeout(timer);
			socket.destroy();
			resolve({ accepted: false, error: error.code });
		});
	});
}

(hasUWS && openssl ? describe : describe.skip)('real runtime TLS compatibility cipher policy', () => {
	let dir;
	let runtime;
	const certs = {};
	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), 'adapter-tls-compat-'));
		for (const type of ['rsa', 'ec']) {
			const key = join(dir, `${type}.key`);
			const cert = join(dir, `${type}.crt`);
			const algorithm = type === 'rsa' ? ['-newkey', 'rsa:2048'] : ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256'];
			execFileSync(openssl, ['req', '-x509', ...algorithm, '-sha256', '-days', '2', '-nodes', '-keyout', key, '-out', cert, '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
			certs[type] = { key, cert, fingerprint: new X509Certificate(readFileSync(cert)).fingerprint256 };
		}
		copyFileSync(certs.rsa.key, join(dir, 'live.key'));
		copyFileSync(certs.rsa.cert, join(dir, 'live.crt'));
		runtime = await startRealRuntime({ variant: 'tlscompat', env: {
			SSL_CERT: join(dir, 'live.crt'), SSL_KEY: join(dir, 'live.key'),
			SSL_CIPHER_POLICY: 'compatibility', SSL_RELOAD_DEBOUNCE_MS: '20'
		} });
	}, 120000);
	afterAll(async () => {
		if (runtime) await runtime.stop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	async function assertLegacy(type, servername) {
		for (const cipher of legacy[type]) {
			expect(await handshake(runtime.port, 'TLSv1.2', cipher, servername), `${type} ${servername ?? 'default'} ${cipher}`)
				.toMatchObject({ accepted: true, protocol: 'TLSv1.2', cipher });
		}
		expect(await handshake(runtime.port, 'TLSv1.3', 'TLS_AES_128_GCM_SHA256', servername)).toMatchObject({ accepted: true, protocol: 'TLSv1.3' });
		for (const version of ['TLSv1', 'TLSv1.1']) {
			expect(await handshake(runtime.port, version, 'AES128-SHA', servername)).toMatchObject({ accepted: false, error: 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION' });
		}
	}

	it('accepts legacy TLS 1.2 suites at boot and after RSA to ECDSA SNI renewal, still refusing TLS 1.0 and 1.1', async () => {
		await assertLegacy('rsa', undefined);
		await assertLegacy('rsa', 'localhost');
		copyFileSync(certs.ec.key, join(dir, 'live.key'));
		copyFileSync(certs.ec.cert, join(dir, 'live.crt'));
		await expect.poll(async () => (await handshake(runtime.port, 'TLSv1.3', 'TLS_AES_128_GCM_SHA256', 'localhost')).fingerprint, { timeout: 10000 }).toBe(certs.ec.fingerprint);
		await assertLegacy('ec', 'localhost');
		// A client without SNI keeps the boot certificate and its context.
		await assertLegacy('rsa', undefined);
	}, 30000);
});
