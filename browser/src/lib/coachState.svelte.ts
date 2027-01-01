import { onMount } from 'svelte';
import { lockStatus, type LockTimes } from './lock';
import { getStorage, onStorageChanged, type StorageChanges } from './storage';

export class CoachState {
	// False until storage has been read, so a page can wait instead of
	// flashing the defaults.
	ready = $state(false);
	connected = $state(false);
	private reconnectAt = $state(0);
	private times = $state<LockTimes>({ focus_until: 0, release_until: 0 });
	private now = $state(Date.now());

	status = $derived(lockStatus(this.times, this.now));
	// Seconds until the next connection attempt; 0 while one is under way.
	retryIn = $derived(
		this.connected ? 0 : Math.max(0, Math.ceil((this.reconnectAt - this.now) / 1000))
	);

	constructor() {
		onMount(() => {
			let active = true;

			const readAll = async () => {
				const res = await getStorage('focus_until', 'release_until', 'connected', 'reconnect_at');
				if (!active) return;
				this.times = { focus_until: res.focus_until, release_until: res.release_until };
				this.connected = res.connected;
				this.reconnectAt = res.reconnect_at;
				this.now = Date.now();
				this.ready = true;
			};

			void readAll();

			// Storage can go stale on a long-lived page: the background may have
			// been asleep when it should have written, or a change event got lost
			// across a worker restart. Anchor on the background's live socket
			// state at mount, then re-read periodically to converge no matter
			// what was missed.
			browser.runtime
				.sendMessage({ type: 'get_connection' })
				.then((res: { connected?: boolean } | undefined) => {
					if (active && typeof res?.connected === 'boolean') this.connected = res.connected;
				})
				.catch(() => {});
			const poll = setInterval(readAll, 10_000);
			const tick = setInterval(() => (this.now = Date.now()), 1000);

			const unsubscribe = onStorageChanged((changes: StorageChanges) => {
				if (changes.focus_until) this.times.focus_until = changes.focus_until.newValue;
				if (changes.release_until) this.times.release_until = changes.release_until.newValue;
				if (changes.connected) this.connected = changes.connected.newValue;
				if (changes.reconnect_at) this.reconnectAt = changes.reconnect_at.newValue;
				this.now = Date.now();
			});

			return () => {
				active = false;
				clearInterval(poll);
				clearInterval(tick);
				unsubscribe();
			};
		});
	}

	async refresh(): Promise<void> {
		try {
			await browser.runtime.sendMessage({ type: 'get_focusing' });
		} catch (error) {
			console.error('Error sending get_focusing request:', error);
		}
	}

	async reconnect(): Promise<void> {
		try {
			await browser.runtime.sendMessage({ type: 'reconnect' });
		} catch (error) {
			console.error('Error sending reconnect message:', error);
		}
	}
}
