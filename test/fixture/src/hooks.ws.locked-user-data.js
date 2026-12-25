// Locks the connection's user data with the Object method the client names, in
// the hook it names. `later` is outside of any hook the adapter waits for.
const text = (data) => Buffer.from(data).toString();
export function upgrade({ url }) {
	const [when, how] = decodeURIComponent(url.split('?')[1] ?? '').split(' ');
	return { when, how };
}
export async function subscribe(_ws, topic) {
	if (topic.startsWith('slow')) await new Promise((resolve) => setTimeout(resolve, 30));
}
const soon = () => new Promise((resolve) => setTimeout(resolve, 5));
export function open(ws) {
	const user = ws.getUserData();
	if (user.when === 'open') Object[user.how](user);
	if (user.when === 'open-awaited') return soon().then(() => { Object[user.how](user); });
}
export function message(ws, { data }) {
	const user = ws.getUserData();
	if (text(data) !== 'lock') return;
	if (user.when === 'message') Object[user.how](user);
	if (user.when === 'message-awaited') return soon().then(() => { Object[user.how](user); });
	if (user.when === 'later') setTimeout(() => { Object[user.how](user); ws.send('locked'); }, 0);
}
export function close(ws) {
	const user = ws.getUserData();
	if (user.when === 'close') Object[user.how](user);
}
