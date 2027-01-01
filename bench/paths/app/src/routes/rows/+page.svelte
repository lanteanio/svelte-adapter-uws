<script>
	let { data } = $props();
</script>

<svelte:head><title>Price list</title></svelte:head>

<h1>Price list</h1>
<table>
	<tbody>
		{#each data.rows as row (row.id)}
			<tr><td>{row.id}</td><td>{row.name}</td><td>{row.price.toFixed(2)}</td></tr>
		{/each}
	</tbody>
</table>
