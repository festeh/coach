<script lang="ts">
	import { RotateCw } from 'lucide-svelte';

	let { updateFocus }: { updateFocus: () => void } = $props();
</script>

<button
	type="button"
	class="inline-flex items-center gap-2 text-sm font-medium transition-colors"
	style:color="var(--color-ink-muted)"
	onclick={updateFocus}
	onmouseenter={(e) => ((e.currentTarget as HTMLElement).style.color = 'var(--color-accent)')}
	onmouseleave={(e) => ((e.currentTarget as HTMLElement).style.color = 'var(--color-ink-muted)')}
>
	<RotateCw size={14} />
	<span>Refresh</span>
</button>
