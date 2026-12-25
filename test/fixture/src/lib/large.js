// More than the socket buffers of a loopback connection take, so the rest waits
// in the server until the client reads.
export const SIZE = 32 * 1024 * 1024;

/** @type {Uint8Array | undefined} */
let bytes;

export function large() {
	return bytes ??= new Uint8Array(SIZE).fill(0x6c);
}
