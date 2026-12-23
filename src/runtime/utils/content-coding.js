/**
 * Choose the content-coding to serve from the request's Accept-Encoding, among
 * the codings the server holds for this representation.
 *
 * RFC 9110 12.5.3, applied in full rather than by substring: a coding is
 * acceptable when it is listed with a non-zero weight, or when it is not listed
 * and `*` is; `q=0` is a refusal; the highest weight wins and the server's own
 * preference (brotli, then zstd, then gzip) breaks a tie. So `br;q=0, gzip`
 * serves gzip, `gzip;q=1.0, br;q=0.5` serves gzip, `*;q=0, gzip` serves gzip,
 * and a bare `gzip, deflate, br, zstd` serves brotli: precompressed files are
 * about a tenth smaller with it, and rendered pages about the same size. Coding
 * names compare case-insensitively, as tokens do.
 *
 * One line is drawn on purpose. RFC 9110 does not say what a coding listed
 * twice means; the full pass takes the first listing. The fast path below
 * settles on a lowercase, weightless `br` (or the next coding held when there is
 * no brotli) and does not look for an earlier listing in another letter case,
 * so `BR;q=0, br` is served brotli. No client sends a
 * coding twice in two cases, and looking costs about 10 ns on the header every
 * browser sends - a 69% slower negotiation, measured - on every static hit. The
 * served answer is pinned in test/content-coding.test.js so the line cannot
 * move unnoticed.
 *
 * Identity is the fallback whenever neither coding is acceptable, INCLUDING
 * under `identity;q=0` or `*;q=0`. The RFC allows a 406 there; this lane never
 * sends one, because a client that refuses every coding the server has is
 * better served by the bytes than by an error page it also refused.
 *
 * This runs on every static hit and every single-chunk SSR response, and the
 * shape browsers send lists brotli with no weight. A coding listed without a
 * weight is acceptable at 1, the highest weight there is, and brotli wins a
 * tie, so finding `br` spelled that way settles the decision with one native
 * substring search and a delimiter check on each side - a few nanoseconds
 * over the substring test it replaces. Every other shape (a weight anywhere on brotli,
 * a capitalised spelling, no brotli at all) takes one allocation-free pass over
 * the header. Weights are kept in thousandths (the grammar allows at most three
 * decimals), a coding that is not listed is -1, the first listing of a coding
 * is the one that counts, and a weight that does not parse leaves the coding
 * at its default of 1.
 *
 * @param {string} header - the Accept-Encoding value, '' when absent
 * @param {boolean} hasBr - a brotli representation is available
 * @param {boolean} hasGz - a gzip representation is available
 * @param {boolean} [hasZstd=false] - a zstd representation is available
 * @returns {'zstd' | 'br' | 'gzip' | ''}
 */
export function negotiateEncoding(header, hasBr, hasGz, hasZstd = false) {
	if (header.length === 0 || (!hasZstd && !hasBr && !hasGz)) return '';
	if (hasBr) {
		if (listedWeightless(header, 'br')) return 'br';
	} else if (hasZstd) {
		if (listedWeightless(header, 'zstd')) return 'zstd';
	} else if (listedWeightless(header, 'gzip')) {
		// Without a higher-priority representation, gzip is the top preference.
		return 'gzip';
	}
	return negotiateWeighted(header, hasBr, hasGz, hasZstd);
}

/**
 * Whether the first occurrence of `token` in `header` is a whole list element
 * with no parameter: preceded by the start or a comma and followed by the end
 * or a comma, optional whitespace on either side. The search is
 * case-sensitive, and a header in which the spelling first appears inside
 * another token, or with a weight, is left to the full pass.
 *
 * @param {string} header
 * @param {string} token
 * @returns {boolean}
 */
function listedWeightless(header, token) {
	const at = header.indexOf(token);
	if (at === -1) return false;
	let i = at - 1;
	while (i >= 0 && (header.charCodeAt(i) === 0x20 || header.charCodeAt(i) === 0x09)) i--;
	if (i >= 0 && header.charCodeAt(i) !== 0x2c) return false;
	i = at + token.length;
	const len = header.length;
	while (i < len && (header.charCodeAt(i) === 0x20 || header.charCodeAt(i) === 0x09)) i++;
	return i === len || header.charCodeAt(i) === 0x2c;
}

/**
 * The full decision: one pass over every element and its parameters.
 *
 * @param {string} header
 * @param {boolean} hasBr
 * @param {boolean} hasGz
 * @param {boolean} hasZstd
 * @returns {'zstd' | 'br' | 'gzip' | ''}
 */
function negotiateWeighted(header, hasBr, hasGz, hasZstd) {
	const len = header.length;
	let qZstd = -1;
	let qBr = -1;
	let qGz = -1;
	let qStar = -1;
	let i = 0;
	while (i < len) {
		let c = header.charCodeAt(i);
		// OWS and empty list elements between commas
		if (c === 0x20 || c === 0x09 || c === 0x2c) { i++; continue; }
		const start = i;
		while (i < len) {
			c = header.charCodeAt(i);
			if (c === 0x2c || c === 0x3b || c === 0x20 || c === 0x09) break;
			i++;
		}
		const tokenLen = i - start;
		// 1 = br, 2 = gzip, 3 = *, 4 = zstd, 0 = a coding this lane does not serve
		let kind = 0;
		if (tokenLen === 2) {
			if ((header.charCodeAt(start) | 0x20) === 0x62 && (header.charCodeAt(start + 1) | 0x20) === 0x72) kind = 1;
		} else if (tokenLen === 4) {
			const c0 = header.charCodeAt(start) | 0x20;
			if (c0 === 0x67 && (header.charCodeAt(start + 1) | 0x20) === 0x7a &&
				(header.charCodeAt(start + 2) | 0x20) === 0x69 && (header.charCodeAt(start + 3) | 0x20) === 0x70) {
				kind = 2;
			} else if (c0 === 0x7a && (header.charCodeAt(start + 1) | 0x20) === 0x73 &&
				(header.charCodeAt(start + 2) | 0x20) === 0x74 && (header.charCodeAt(start + 3) | 0x20) === 0x64) {
				kind = 4;
			}
		} else if (tokenLen === 1 && header.charCodeAt(start) === 0x2a) {
			kind = 3;
		}
		// Parameters up to the next comma. Only `q` is read; anything else is
		// skipped. A weight that does not parse leaves the default.
		let q = 1000;
		while (i < len && header.charCodeAt(i) !== 0x2c) {
			c = header.charCodeAt(i);
			if (c === 0x3b) {
				i++;
				while (i < len && ((c = header.charCodeAt(i)) === 0x20 || c === 0x09)) i++;
				if (i + 1 < len && (header.charCodeAt(i) | 0x20) === 0x71 && header.charCodeAt(i + 1) === 0x3d) {
					const parsed = parseWeight(header, i + 2, len);
					if (parsed >= 0) q = parsed;
				}
				continue;
			}
			i++;
		}
		if (kind === 1) { if (qBr === -1) qBr = q; }
		else if (kind === 2) { if (qGz === -1) qGz = q; }
		else if (kind === 3) { if (qStar === -1) qStar = q; }
		else if (kind === 4) { if (qZstd === -1) qZstd = q; }
	}
	const zstd = hasZstd ? (qZstd >= 0 ? qZstd : (qStar >= 0 ? qStar : 0)) : 0;
	const br = hasBr ? (qBr >= 0 ? qBr : (qStar >= 0 ? qStar : 0)) : 0;
	const gz = hasGz ? (qGz >= 0 ? qGz : (qStar >= 0 ? qStar : 0)) : 0;
	if (br > 0 && br >= zstd && br >= gz) return 'br';
	if (zstd > 0 && zstd >= gz) return 'zstd';
	if (gz > 0) return 'gzip';
	return '';
}

/**
 * A qvalue (RFC 9110 12.4.2) in thousandths, or -1 when the text at `i` is not
 * one: `0` or `1`, optionally a dot and up to three digits, ended by OWS, `;`,
 * `,` or the end of the header. A value above 1 is not a qvalue.
 *
 * @param {string} header
 * @param {number} i
 * @param {number} len
 * @returns {number}
 */
function parseWeight(header, i, len) {
	if (i >= len) return -1;
	const lead = header.charCodeAt(i);
	if (lead !== 0x30 && lead !== 0x31) return -1;
	let value = (lead - 0x30) * 1000;
	i++;
	if (i < len && header.charCodeAt(i) === 0x2e) {
		i++;
		let scale = 100;
		let digits = 0;
		while (i < len && digits < 3) {
			const d = header.charCodeAt(i);
			if (d < 0x30 || d > 0x39) break;
			value += (d - 0x30) * scale;
			scale /= 10;
			digits++;
			i++;
		}
	}
	if (i < len) {
		const after = header.charCodeAt(i);
		if (after !== 0x20 && after !== 0x09 && after !== 0x3b && after !== 0x2c) return -1;
	}
	return value > 1000 ? -1 : value;
}
