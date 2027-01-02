<script>
	import { on } from 'svelte-adapter-uws/client';

	let news = $state('');

	function listen() {
		on('early-news').subscribe((event) => { if (event) news = event.data; });
	}
</script>

<button onclick={listen}>Listen</button>
<p id="news">{news}</p>
