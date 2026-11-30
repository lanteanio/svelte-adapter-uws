import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:tls';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { findOpenssl } from './helpers/openssl.js';
import { parseTlsCipherPolicy, tlsOptions } from '../src/runtime/utils/tls-policy.js';

const openssl = findOpenssl();
if (!openssl && (process.env.REQUIRE_UWS === '1' || process.env.CI === 'true')) {
	throw new Error('TLS policy verification requires openssl for local certificate fixtures');
}
const suites = {
	rsa: ['ECDHE-RSA-AES128-GCM-SHA256', 'ECDHE-RSA-AES256-GCM-SHA384', 'ECDHE-RSA-CHACHA20-POLY1305'],
	ec: ['ECDHE-ECDSA-AES128-GCM-SHA256', 'ECDHE-ECDSA-AES256-GCM-SHA384', 'ECDHE-ECDSA-CHACHA20-POLY1305']
};
const rejected = ['ECDHE-RSA-AES128-SHA', 'ECDHE-RSA-AES256-SHA', 'ECDHE-ECDSA-AES128-SHA', 'AES128-SHA', 'AES256-SHA', 'AES128-GCM-SHA256'];
const tls13 = ['TLS_AES_128_GCM_SHA256', 'TLS_AES_256_GCM_SHA384', 'TLS_CHACHA20_POLY1305_SHA256'];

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

it('requires an explicit compatibility opt-in and rejects misspelled policies', () => {
	expect(parseTlsCipherPolicy()).toBe('aead');
	expect(() => parseTlsCipherPolicy('aeadd')).toThrow('SSL_CIPHER_POLICY');
	expect(tlsOptions('cert', 'key', 'compatibility')).toEqual({ cert_file_name: 'cert', key_file_name: 'key' });
});

it.each(['', 'aeadd', 'AEAD', ' aead ', 'compat', null])('rejects invalid cipher policy %j', (policy) => {
	expect(() => parseTlsCipherPolicy(policy)).toThrow('SSL_CIPHER_POLICY');
});
it.each(['aead', 'compatibility'])('accepts supported cipher policy %s', (policy) => {
	expect(parseTlsCipherPolicy(policy)).toBe(policy);
});

(hasUWS && openssl ? describe : describe.skip)('real runtime TLS cipher policy', () => {
	let dir;
	let runtime;
	const certs = {};
	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), 'adapter-tls-policy-'));
		for (const type of ['rsa', 'ec']) {
			const key = join(dir, `${type}.key`);
			const cert = join(dir, `${type}.crt`);
			const algorithm = type === 'rsa' ? ['-newkey', 'rsa:2048'] : ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256'];
			execFileSync(openssl, ['req', '-x509', ...algorithm, '-sha256', '-days', '2', '-nodes', '-keyout', key, '-out', cert, '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
			certs[type] = { key, cert, fingerprint: new X509Certificate(readFileSync(cert)).fingerprint256 };
		}
		copyFileSync(certs.rsa.key, join(dir, 'live.key'));
		copyFileSync(certs.rsa.cert, join(dir, 'live.crt'));
		runtime = await startRealRuntime({ variant: 'tlspolicy', env: {
			SSL_CERT: join(dir, 'live.crt'), SSL_KEY: join(dir, 'live.key'), SSL_RELOAD_DEBOUNCE_MS: '20'
		} });
	}, 120000);
	afterAll(async () => {
		if (runtime) await runtime.stop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	async function assertPolicy(type, servername) {
		for (const cipher of suites[type]) {
			const result = await handshake(runtime.port, 'TLSv1.2', cipher, servername);
			expect(result, `${type} ${servername ?? 'default'} ${cipher}`).toMatchObject({ accepted: true, protocol: 'TLSv1.2', cipher });
		}
		const [aes128, aes256] = suites[type];
		for (const offer of [[aes128, aes256], [aes256, aes128]]) {
			const result = await handshake(runtime.port, 'TLSv1.2', offer.join(':'), servername);
			expect(result).toMatchObject({ accepted: true, protocol: 'TLSv1.2', cipher: offer[0] });
		}
		for (const cipher of tls13) {
			expect(await handshake(runtime.port, 'TLSv1.3', cipher, servername)).toMatchObject({ accepted: true, protocol: 'TLSv1.3', cipher });
		}
		for (const cipher of rejected) {
			expect(await handshake(runtime.port, 'TLSv1.2', cipher, servername), cipher).toMatchObject({ accepted: false, error: expect.stringMatching(/ALERT_HANDSHAKE_FAILURE$/) });
		}
		for (const version of ['TLSv1', 'TLSv1.1']) {
			expect(await handshake(runtime.port, version, 'AES128-SHA', servername)).toMatchObject({ accepted: false, error: 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION' });
		}
	}

	it('rejects legacy suites at boot and after RSA to ECDSA SNI renewal, preserving AEAD clients', async () => {
		await assertPolicy('rsa', undefined);
		await assertPolicy('rsa', 'localhost');
		copyFileSync(certs.ec.key, join(dir, 'live.key'));
		copyFileSync(certs.ec.cert, join(dir, 'live.crt'));
		await expect.poll(async () => (await handshake(runtime.port, 'TLSv1.3', tls13[0], 'localhost')).fingerprint, { timeout: 10000 }).toBe(certs.ec.fingerprint);
		await assertPolicy('ec', 'localhost');
		await assertPolicy('rsa', undefined);
	}, 30000);
});
