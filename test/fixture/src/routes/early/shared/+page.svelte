<script>
	import { on, status } from 'svelte-adapter-uws/client';

	const news = on('early-news');
</script>

<p id="status">{$status}</p>
<p id="news">{$news?.data ?? ''}</p>
