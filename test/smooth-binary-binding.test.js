import { it, expect } from 'vitest';
import { mockWs } from './_helpers.js';
import { WS_CAPS } from '../src/runtime/utils.js';
import { FRAME_ENCODER, borrowFrameWriter } from '../src/runtime/wire.js';
import { createSmoothWireCodec } from '../src/plugins/smooth/server.js';
import { SmoothDecodeDict, decodeSmooth, OP_STATE_BINARY, OP_XY } from '../src/plugins/smooth/codec.js';

function attach(codec) {
	const socket = mockWs();
	socket.getUserData()[WS_CAPS] = new Set([codec.capability]);
	return codec.state.onAttach(socket);
}

it.each([false, true])('uses each publisher\'s binary encoder with a shared socket dictionary (plain first: %s)', (plainFirst) => {
	const plain = createSmoothWireCodec();
	const first = createSmoothWireCodec({ encodeBinary: (s) => Uint8Array.of(1, s.x) });
	const second = createSmoothWireCodec({ encodeBinary: (s) => Uint8Array.of(2, s.y) });
	const state = attach(plainFirst ? plain : first);
	const decoder = new SmoothDecodeDict({ decodeBinary: (bytes) => Array.from(bytes) });
	const data = { key: 'p', data: { x: 7, y: 13 } };
	for (const borrowed of [false, true]) {
		for (const [codec, expected] of [[first, [1, 7]], [second, [2, 13]], [plain, data.data]]) {
			const writer = codec[FRAME_ENCODER];
			expect(writer.encode).toBe(codec.encode);
			const scratch = borrowed ? borrowFrameWriter() : null;
			try {
				if (borrowed) expect(scratch).not.toBeNull();
				const payload = borrowed
					? writer.write('update', data, state, scratch)
					: codec.encode('update', data, state);
				expect(payload[0]).toBe(codec === plain ? OP_XY : OP_STATE_BINARY);
				expect(decodeSmooth(payload, decoder, 1)?.data).toEqual({ key: 'p', data: expected });
			} finally {
				scratch?.release();
			}
		}
	}
});

it('preserves each binary batch entry when the encoder reuses a Buffer', () => {
	const scratch = Buffer.alloc(1);
	const codec = createSmoothWireCodec({
		encodeBinary(value) {
			scratch[0] = value;
			return scratch;
		}
	});
	const updates = [{ key: 'a', data: 2 }, { key: 'b', data: 9 }];
	const payload = codec.encode('update-batch', { updates }, attach(codec));
	const decoder = new SmoothDecodeDict({ decodeBinary: (bytes) => bytes[0] });
	expect(decodeSmooth(payload, decoder, 1)?.data).toEqual({ updates });
});
