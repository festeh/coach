<script lang="ts">
	import { Lock, LockOpen, Timer } from 'lucide-svelte';
	import { formatLeft } from '../lib/format';
	import type { LockStatus } from '../lib/lock';

	let {
		status,
		compact = false,
		stale = false
	}: { status: LockStatus; compact?: boolean; stale?: boolean } = $props();

	const LOOKS = {
		locked: { word: 'Locked', icon: Lock, color: 'var(--color-accent)' },
		focus: { word: 'Focus', icon: Timer, color: 'var(--color-accent)' },
		released: { word: 'Unlocked', icon: LockOpen, color: 'var(--color-good)' }
	};

	const look = $derived(LOOKS[status.state]);
	const Icon = $derived(look.icon);
	const color = $derived(
		status.state === 'released' && status.left < 60 ? 'var(--color-soon)' : look.color
	);
</script>

{#if compact}
	<div class="inline-flex items-center gap-2 text-sm">
		<Icon size={13} {color} />
		<span class="font-medium" style:color="var(--color-ink)">{look.word}</span>
		{#if status.state !== 'locked'}
			<span class="tabular-nums" style:color="var(--color-ink-muted)">{formatLeft(status.left)}</span>
		{/if}
	</div>
{:else}
	<div
		class="px-5 pt-5 pb-[22px] select-none"
		style:background-color="color-mix(in oklab, {color} 14%, var(--color-surface))"
		style:filter={stale ? 'saturate(0.45)' : undefined}
	>
		{#if status.state === 'locked'}
			<div class="flex items-center gap-3.5 text-[40px] font-light tracking-tight leading-[1.1]">
				<Icon size={32} {color} />
				{look.word}
			</div>
		{:else}
			<div class="flex items-center gap-2 text-[15px] font-semibold" style:color>
				<Icon size={16} />
				{look.word}
			</div>
			<div class="mt-3 -ml-[3px] text-[64px] font-light tracking-tight leading-none tabular-nums">
				{formatLeft(status.left)}
			</div>
		{/if}
	</div>
{/if}
