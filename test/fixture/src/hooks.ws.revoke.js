// Server-initiated revocation, for the revocation suite. A client asks to be
// closed with {type:'revoke', code, reason}, standing in for the app deciding
// to revoke it; {type:'opens', nonce} answers on `rpc` with how many
// connections have opened, so a suite can tell whether a client reconnected.

let opens = 0;

export function open() {
	opens++;
}

export function message(ws, ctx) {
	let request;
	try { request = JSON.parse(Buffer.from(ctx.data).toString()); } catch { return; }
	if (request.type === 'revoke') {
		ws.end(Number.isInteger(request.code) ? request.code : 4403, String(request.reason ?? ''));
		return;
	}
	if (request.type === 'opens') {
		ctx.platform.send(ws, 'rpc', 'opens', { nonce: request.nonce, opens });
	}
}
