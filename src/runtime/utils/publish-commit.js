import { completeSerializedEnvelope } from './epoch.js';

/**
 * What `options.onCommit` of one published event is told. `json` is a getter of
 * the class, so nobody pays for the text who does not read it, and a commit
 * still compares and clones as `{ relayed, seq }`.
 */
export class PublishCommit {
	/** @type {string | null} */
	#json = null;
	#read;

	/** @param {boolean} relayed @param {number | null} seq @param {() => string} read - the JSON text of the published data */
	constructor(relayed, seq, read) {
		this.relayed = relayed;
		this.seq = seq;
		this.#read = read;
	}

	get json() { return this.#json ??= this.#read(); }
}

/**
 * The commit of an event whose envelope was built from the other arguments. A
 * function of its own, so that the closure costs a publish without `onCommit`
 * nothing.
 *
 * @param {boolean} relayed
 * @param {string} envelope
 * @param {string} topic
 * @param {string} event
 * @param {number | null} seq
 * @param {number | null | undefined} jitterMs
 * @param {number | null} epoch
 */
export function commitOf(relayed, envelope, topic, event, seq, jitterMs, epoch) {
	return new PublishCommit(relayed, seq, () => {
		// Names go into an envelope as they are, in quotes.
		const start = '{"topic":"","event":"","data":'.length + topic.length + event.length;
		return envelope.slice(start, -completeSerializedEnvelope('', seq, jitterMs, epoch).length);
	});
}
