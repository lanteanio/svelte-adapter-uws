import { expect } from 'vitest';

// Keep the writer subscribed. Native publish from an unsubscribed socket
// can do nothing even when a reader belongs to the target cohort.
export function checkRawPublish(writer, reader, join) {
	const names = ['room\0json', 'room\0bin', 'room\0json4'];
	if (join) {
		for (const name of names) {
			join(reader, name);
			expect(reader.isSubscribed(name)).toBe(true);
		}
	}
	expect(writer.isSubscribed('scan')).toBe(true);
	const bytes = new TextEncoder().encode(names[0]);
	for (const topic of [...names, bytes, bytes.buffer, '', 'room\n', 'x'.repeat(257), 'invalid\ud800']) {
		expect(() => writer.publish(topic, 'forbidden-raw')).toThrow(TypeError);
	}
	// The ordinary publish is also a delivery barrier for the earlier
	// attempts. The reader must get this frame on the same connection.
	expect(writer.publish('room', 'raw-publication')).toBe(true);
}
