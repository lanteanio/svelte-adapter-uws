/** Describe a rejected value without reading its contents or invoking application code.
 * @param {unknown} value
 */
export function describeKind(value) {
	if (value === null) return 'null';
	if (value === undefined) return 'undefined';
	const kind = typeof value;
	return kind === 'object' ? 'an object' : 'a ' + kind;
}
