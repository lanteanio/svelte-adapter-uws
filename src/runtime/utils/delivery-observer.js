import { types } from 'node:util';
import { diagnosticError, emitOperationalEvent } from '../diagnostic.js';
import { ADAPTER_ERROR_IDS } from '../error-registry.js';
import { monotonicNow } from '../runtime.js';
import { privateValueMetadata } from './observability-privacy.js';

const REPORT_INTERVAL_MS = 10_000;

/**
 * The state behind `platform.observeDelivery`: one observer per worker, asked
 * about an event before this worker hands it to its subscribers and told
 * afterwards whether the transport took it.
 *
 * A lane calls `ask` before it stamps the event, so that an observer that
 * publishes cannot get its own event ahead of a sequence number already given
 * out. It keeps the answer, delivers nothing here when that is `false`, and
 * passes it to `settle` in a `finally`.
 */
export function createDeliveryObserver() {
	/** @type {{ observer: (delivery: { topic: string, event: string, data: unknown, recipients: number }) => unknown } | null} */
	let installed = null;
	const reported = { decision: { at: -Infinity, repeated: 0 }, settlement: { at: -Infinity, repeated: 0 } };

	/** @param {string} topic @param {'decision' | 'settlement'} phase @param {unknown} error */
	function failed(topic, phase, error) {
		// It runs for every event, so a broken one is reported once per interval.
		const last = reported[phase];
		const at = monotonicNow();
		if (at - last.at < REPORT_INTERVAL_MS) { last.repeated++; return; }
		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: 'runtime.websocket',
			event: 'ws.delivery-observer.failed',
			severity: 'error',
			dataClass: 'application',
			message: 'The platform.observeDelivery callback failed.',
			attributes: {
				errorId: ADAPTER_ERROR_IDS.DELIVERY_OBSERVER_FAILED,
				phase,
				topic: privateValueMetadata(topic, 'topic'),
				repeated: last.repeated,
				error: diagnosticError(error)
			}
		});
		last.at = at;
		last.repeated = 0;
	}

	/** @returns {false | null | ((accepted: boolean) => void)} */
	function decide({ observer }, topic, event, data, recipients) {
		try {
			const answer = observer({ topic, event, data, recipients });
			if (answer === false || typeof answer === 'function') return /** @type {any} */ (answer);
			if (answer === undefined || answer === true) return null;
			// An async observer has answered too late, whatever its promise becomes.
			if (types.isPromise(answer)) answer.catch(() => {});
			throw new TypeError('observeDelivery must return false, a function or nothing, and cannot be async');
		} catch (error) {
			failed(topic, 'decision', error);
			return false;
		}
	}

	return {
		/** Whether an observer is installed. */
		get armed() { return installed !== null; },

		/** @param {(delivery: { topic: string, event: string, data: unknown, recipients: number }) => unknown} observer */
		observe(observer) {
			if (typeof observer !== 'function') throw new TypeError('observeDelivery requires a function');
			if (installed !== null) throw new Error('A delivery observer is already installed');
			const own = installed = { observer };
			return () => { if (installed === own) installed = null; };
		},

		reset() { installed = null; },

		/**
		 * `false` refuses the event on this worker, a function wants to be told
		 * the outcome, and null asks for nothing more.
		 *
		 * @param {string} topic
		 * @param {string} event
		 * @param {unknown} data
		 * @param {number} recipients
		 * @returns {false | null | ((accepted: boolean) => void)}
		 */
		ask(topic, event, data, recipients) {
			// Small enough to be inlined, as every publish comes by here.
			return installed === null || recipients <= 0 ? null : decide(installed, topic, event, data, recipients);
		},

		/**
		 * Ask about an event that is at hand as its JSON envelope only.
		 *
		 * @param {string} topic @param {string} envelope @param {number} recipients
		 */
		askEnvelope(topic, envelope, recipients) {
			if (installed === null || recipients <= 0) return null;
			const { event, data } = JSON.parse(envelope);
			return this.ask(topic, event, data, recipients);
		},

		/**
		 * Ask about each entry of a batch on one topic. Null without an observer.
		 *
		 * @param {string} topic
		 * @param {string} event
		 * @param {unknown[]} datas
		 * @param {number} recipients
		 * @param {ArrayLike<number> | null} left - per entry, how many of them it leaves out
		 */
		askBatch(topic, event, datas, recipients, left) {
			if (installed === null) return null;
			const settlements = datas.map((data, i) => this.ask(topic, event, data, recipients - (left?.[i] ?? 0)));
			const refused = [];
			for (let i = 0; i < settlements.length; i++) if (settlements[i] === false) refused.push(i);
			return { settlements, refused, accepted: /** @type {boolean[]} */ ([]) };
		},

		/** @param {string} topic @param {{ settlements: any[], accepted: boolean[] }} asked */
		settleBatch(topic, { settlements, accepted }) {
			for (let i = 0; i < settlements.length; i++) this.settle(topic, settlements[i], accepted[i] === true);
		},

		/**
		 * @param {string} topic
		 * @param {false | null | undefined | ((accepted: boolean) => void)} settlement - what `ask` returned
		 * @param {boolean} accepted
		 */
		settle(topic, settlement, accepted) {
			if (!settlement) return;
			try {
				const told = /** @type {unknown} */ (settlement(accepted));
				if (types.isPromise(told)) told.catch((error) => failed(topic, 'settlement', error));
			} catch (error) { failed(topic, 'settlement', error); }
		}
	};
}
