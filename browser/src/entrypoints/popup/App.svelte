<script lang="ts">
	import './app.css';
	import { onMount } from 'svelte';
	import { Settings, MessageCircle, History, ScrollText } from 'lucide-svelte';
	import FocusStatus from '../../components/FocusStatus.svelte';
	import { CoachState } from '../../lib/coachState.svelte';

	const coach = new CoachState();
	onMount(() => void coach.refresh());

	function openTab(url: string) {
		browser.tabs.create({ url });
		window.close();
	}

	const buttons = [
		{ label: 'Chat', icon: MessageCircle, open: () => openTab(browser.runtime.getURL('/chat.html')) },
		{ label: 'Distractions', icon: ScrollText, open: () => openTab(browser.runtime.getURL('/releases.html')) },
		{ label: 'Visits', icon: History, open: () => openTab(browser.runtime.getURL('/visits.html')) },
		{ label: 'Settings', icon: Settings, open: () => browser.runtime.openOptionsPage() }
	];
</script>

{#if coach.ready}
	<main>
		{#if !coach.connected}
			<button
				type="button"
				class="block w-full px-5 py-2 text-left text-[13px] tabular-nums bg-bad/15 hover:bg-bad/30 transition-colors"
				style:color="oklch(0.82 0.11 25)"
				onclick={() => coach.reconnect()}
			>
				{coach.retryIn > 0 ? `Offline, retry in ${coach.retryIn} s` : 'Offline, retrying'}
			</button>
		{/if}

		<FocusStatus status={coach.status} stale={!coach.connected} />

		<nav class="flex gap-1 px-3 py-2">
			{#each buttons as { label, icon: Icon, open } (label)}
				<button
					type="button"
					class="flex flex-auto items-center justify-center gap-[7px] px-1 py-[11px] rounded-[9px] text-[13px] text-ink-muted hover:text-ink hover:bg-surface-2 transition-colors"
					onclick={open}
				>
					<Icon size={18} />
					{label}
				</button>
			{/each}
		</nav>
	</main>
{/if}
