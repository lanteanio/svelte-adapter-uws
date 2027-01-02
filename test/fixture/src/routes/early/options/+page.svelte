<script>
	import { connect } from 'svelte-adapter-uws/client';

	// The server cannot answer this request for the browser.
	const { status } = connect({ auth: true });
</script>

<p id="status">{$status}</p>
