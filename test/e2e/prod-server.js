// Starts the production server.
// Exits cleanly when stdin closes, ensuring V8 coverage is flushed.

// Set port via env (the built server reads PORT). Port arrives as
// argv[2] from global-setup; fallback to E2E_PROD_PORT so this script
// works standalone too.
const port = process.argv[2] || process.env.E2E_PROD_PORT;
if (!port) {
	console.error('prod-server: pass a port via argv[2] or E2E_PROD_PORT env');
	process.exit(1);
}
process.env.PORT = port;
process.env.HOST = '127.0.0.1';

// The built entry waits for initialization after binding its socket.
process.send?.({ browserStage: 'importing and initializing the built server' });
await import('../fixture/build/index.js');

process.stdin.resume();
process.stdin.on('end', () => {
	process.exit(0);
});
process.send?.({ browserStage: 'ready' });
