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
