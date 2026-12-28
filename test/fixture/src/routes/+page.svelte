<script>
	import { on, status, connect } from 'svelte-adapter-uws/client';

	let { data } = $props();

	if (typeof window !== 'undefined' && window.__retryOptions) {
		connect(window.__retryOptions);
	}
	const events = on('test-topic');
</script>

<h1>{data.message}</h1>
<p id="status">{$status}</p>
<p id="event">{$events ? JSON.stringify($events) : 'none'}</p>
