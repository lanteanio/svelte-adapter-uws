/**
 * V8 keeps an object literal with a getter as a hash table and looks up every read
 * of it, also that of a plain method, instead of compiling it. The same members
 * defined one after the other make an ordinary object. For objects that every
 * message reads.
 *
 * The prototype of its own matters for a second object of the same kind: on a shared
 * one V8 sees another getter in the place of the first and makes a hash table again.
 * @template {object} T
 * @param {T} literal
 * @returns {T}
 */
export function compiledMembers(literal) {
	const object = Object.create({});
	for (const key of Reflect.ownKeys(literal)) Object.defineProperty(object, key, /** @type {PropertyDescriptor} */ (Object.getOwnPropertyDescriptor(literal, key)));
	return object;
}
