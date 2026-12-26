import { X509Certificate, createPrivateKey } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';

// Keep the boot, cluster acceptor and renewed SNI contexts on one policy.
// TLS 1.3 cipher selection is separate and stays with the native TLS library.
export const AEAD_TLS12_CIPHERS = [
	'ECDHE-ECDSA-AES128-GCM-SHA256', 'ECDHE-RSA-AES128-GCM-SHA256',
	'ECDHE-ECDSA-AES256-GCM-SHA384', 'ECDHE-RSA-AES256-GCM-SHA384',
	'ECDHE-ECDSA-CHACHA20-POLY1305', 'ECDHE-RSA-CHACHA20-POLY1305'
].join(':');

/**
 * @param {string} [value]
 * @param {string} [name] the variable as the operator sets it, prefix included
 */
export function parseTlsCipherPolicy(value = 'aead', name = 'SSL_CIPHER_POLICY') {
	if (value !== 'aead' && value !== 'compatibility') {
		throw new Error(name + ' must be aead or compatibility');
	}
	return value;
}

/** Native compatibility is an explicit opt-in for older CBC/static-RSA clients. */
export function tlsOptions(certPath, keyPath, policy = 'aead') {
	const options = { cert_file_name: certPath, key_file_name: keyPath };
	return parseTlsCipherPolicy(policy) === 'aead'
		? { ...options, ssl_ciphers: AEAD_TLS12_CIPHERS }
		: options;
}

/**
 * Whether a value may be repeated in a message. Key text pasted in place of its
 * path must not be, with or without its PEM lines, encoded or not. Such text
 * has no dot and does not start like a path, or is a line of 60 characters or
 * more in which only a slash of the base64 alphabet makes it look like one.
 */
function looksLikePath(value) {
	return value.length < 1024 && !value.includes('-----') && !/^[A-Za-z0-9+/]{60,}=*$/.test(value) &&
		/^(?:[/.~]|[A-Za-z]:[\\/])[^\r\n:]*$|^[^\r\n:]*\.[^\r\n:]*$/.test(value);
}

/**
 * Whether a pipe has a place in the file system, unlike one of the shell under
 * /dev/fd. Linux finds no path for that one, but only the native call asks it.
 */
function hasName(path) {
	try { return !realpathSync.native(path).startsWith('/dev/fd/'); } catch { return false; }
}

/**
 * Null for a pipe of the shell: it gives its bytes once, and they are the
 * listener's. A named pipe would block the second time it is opened.
 */
function readTlsFile(name, path) {
	try {
		if (!statSync(path).isFIFO()) return readFileSync(path, 'utf8');
		if (!hasName(path)) return null;
	} catch (error) {
		const code = ' (' + (error.code ?? 'read failed') + '). ';
		if (!looksLikePath(path) && !existsSync(path)) {
			throw new Error(name + ' cannot read the file it names' + code + 'Set it to the path of a PEM file, not to the text.');
		}
		throw new Error(name + ' cannot read ' + JSON.stringify(path) + code + 'Check the path and read permissions.');
	}
	throw new Error(name + ' at ' + JSON.stringify(path) + ' is a named pipe. It is opened more than once, so a regular file is needed.');
}

/** Fail before native listener construction, without printing certificate or key data. */
export function checkTlsPair(certPath, keyPath, prefix) {
	const certName = prefix + 'SSL_CERT';
	const keyName = prefix + 'SSL_KEY';
	const certPem = readTlsFile(certName, certPath);
	let cert = null;
	try {
		if (certPem !== null) cert = new X509Certificate(certPem);
	} catch {
		throw new Error(certName + ' at ' + JSON.stringify(certPath) + ' is invalid. Supply a PEM certificate.');
	}
	const keyPem = readTlsFile(keyName, keyPath);
	let key = null;
	try {
		if (keyPem !== null) key = createPrivateKey(keyPem);
	} catch {
		throw new Error(keyName + ' at ' + JSON.stringify(keyPath) + ' is invalid. Supply an unencrypted PEM private key.');
	}
	if (cert !== null && key !== null && !cert.checkPrivateKey(key)) {
		throw new Error(keyName + ' at ' + JSON.stringify(keyPath) + ' does not match ' + certName + ' at ' + JSON.stringify(certPath) + '. Supply a matching certificate and key.');
	}
}
