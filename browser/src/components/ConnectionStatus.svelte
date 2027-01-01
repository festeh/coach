<script lang="ts">
	import type { CoachState } from '../lib/coachState.svelte';

	let { coach }: { coach: CoachState } = $props();

	const text = $derived(
		coach.connected
			? 'Connected'
			: coach.retryIn > 0
				? `Reconnecting in ${coach.retryIn}s`
				: 'Reconnecting'
	);
</script>

<button
	type="button"
	class="inline-flex items-center gap-2 text-sm transition-colors"
	class:cursor-default={coach.connected}
	class:hover:text-ink={!coach.connected}
	onclick={() => coach.reconnect()}
	disabled={coach.connected}
	style:color={coach.connected ? 'var(--color-ink-muted)' : 'var(--color-bad)'}
>
	<span
		class="inline-block w-1.5 h-1.5 rounded-full"
		class:animate-pulse={!coach.connected}
		style:background-color={coach.connected ? 'var(--color-good)' : 'var(--color-bad)'}
	></span>
	<span class="font-medium tabular-nums">{text}</span>
</button>
