import { types as utilTypes } from 'node:util';

/**
 * Brand check for a class's own `instanceof`; a subclass keeps the ordinary
 * prototype check.
 * @param {Function} self
 * @param {Function} base
 * @param {symbol} brand
 * @param {unknown} value
 */
export function brandedInstance(self, base, brand, value) {
	if (self !== base) return Function.prototype[Symbol.hasInstance].call(self, value);
	if (value === null || typeof value !== 'object' || /** @type {any} */ (value)[brand] !== true) return false;
	// Only an actual error carries the brand meaningfully. Both checks read
	// the engine's own error marker: they hold across realms and cannot be
	// spoofed through Symbol.toStringTag or a prototype.
	return typeof Error.isError === 'function' ? Error.isError(value) : utilTypes.isNativeError(value);
}
