// Fixture handler for the client-address variant: reports the client address
// each WebSocket hook is handed, so a suite can compare one client across
// SSR (the `/client-address` route), the authenticate event, the upgrade
// context and the userData a message hook reads.

export function authenticate({ remoteAddress, getClientAddress }) {
	return Response.json({ remoteAddress, clientAddress: getClientAddress() });
}

export function upgrade({ remoteAddress }) {
	return { upgradeAddress: remoteAddress };
}

export function message(ws) {
	const { upgradeAddress, remoteAddress } = ws.getUserData();
	ws.send(JSON.stringify({ upgradeAddress, userDataAddress: remoteAddress }));
}
