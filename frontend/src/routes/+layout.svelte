<script lang="ts">
	import '../app.css';
	import { onMount } from 'svelte';
	import { loadIdentityFromStorage } from '$lib/crypto/identity';
	import type { Identity } from '$lib/crypto/identity';
	import { goto, afterNavigate } from '$app/navigation';
	import { page } from '$app/state';
	import { updated } from '$app/stores';
	import { encodeBase64 } from '$lib/crypto/util';
	import { identityStore, initIdentitySync, broadcastIdentityChange, cacheIdentityInSession, restoreIdentityFromSession, requestIdentityFromTabs } from '$lib/stores/identity';
	import { conversationsStore } from '$lib/stores/conversations';
	import { requestCountStore } from '$lib/stores/requestCount';
	import { register, getProfile, getFlagStatus, getDMInvitations, listPendingInvites, listMyAdminJoinRequests, subscribeNewsletter } from '$lib/api';
	import { initChat } from '$lib/services/chat';
	import { initNotifications } from '$lib/services/notifications';
	import { wsStatus } from '$lib/services/websocket';

	let throttleLevel = $state<'none' | 'throttled' | 'hidden'>('none');
	let showOffline = $state(false);
	let offlineTimer: ReturnType<typeof setTimeout> | null = null;

	// Show "offline" banner only after 5s of sustained disconnection (avoids flashing during reconnects).
	// Only show when the user has an identity — before login, WS is intentionally not connected.
	$effect(() => {
		const hasIdentity = !!$identityStore.identity;
		if (hasIdentity && $wsStatus === 'disconnected') {
			if (!offlineTimer) {
				offlineTimer = setTimeout(() => { showOffline = true; }, 5000);
			}
		} else {
			if (offlineTimer) { clearTimeout(offlineTimer); offlineTimer = null; }
			showOffline = false;
		}
	});

	let totalUnread = $derived($conversationsStore.reduce((sum, c) => sum + c.unreadCount, 0) + $requestCountStore);

	let { children } = $props();

	let checked = $state(false);
	let activeNav = $derived.by(() => {
		const p = page.url.pathname;
		if (p.startsWith('/grid')) return 'grid';
		if (p.startsWith('/chat')) return 'chat';
		if (p.startsWith('/profile')) return 'profile';
		return '';
	});

	// Hide bottom nav on setup/invite pages only
	let showNav = $derived.by(() => {
		const p = page.url.pathname;
		if (p.startsWith('/setup')) return false;
		if (p.startsWith('/invite')) return false;
		return true;
	});

	// Must be called synchronously during component init (not after await)
	afterNavigate(() => {
		if ($updated) {
			window.location.reload();
		}
	});

	onMount(async () => {
		initIdentitySync();

		// Listen for sign-out kick from server (another device signed in with same identity)
		// Await identity clear (fast), then redirect. Skip slow full DB wipe.
		window.addEventListener('signed-out-elsewhere', async () => {
			try {
				const { clearIdentityFromStorage } = await import('$lib/crypto/identity');
				const { clearIdentitySession } = await import('$lib/stores/identity');
				await clearIdentityFromStorage();
				clearIdentitySession();
				localStorage.clear();
				sessionStorage.clear();
			} catch (e) {
				console.error('Sign-out cleanup failed:', e);
			}
			window.location.href = '/setup';
		});

		try {
			// Always load the canonical identity from IndexedDB (shared across all tabs)
			console.log('[layout] Loading identity from storage...');
			const identity = await loadIdentityFromStorage();
			console.log('[layout] Identity loaded:', identity ? `did=${identity.did.slice(-8)}` : 'null');

			// If sessionStorage has a different identity, overwrite it with the canonical one
			const cached = restoreIdentityFromSession();
			if (identity && cached && cached.did !== identity.did) {
				cacheIdentityInSession(identity);
			}
			if (identity) {
				console.log('[layout] Checking registration...');
				const registered = await ensureRegistered(identity);
				console.log('[layout] Registered:', registered);
				if (!registered) {
					const path = page.url.pathname;
					if (path.startsWith('/invite')) {
						// On invite page, keep identity so user can join directly
						cacheIdentityInSession(identity);
						identityStore.set({ identity, loading: false, error: null });
					} else {
						// Server doesn't have this profile — send to setup to pick a name
						identityStore.set({ identity: null, loading: false, error: null });
						if (!path.startsWith('/setup')) {
							checked = true;
							goto('/setup');
							return;
						}
					}
				} else {
					cacheIdentityInSession(identity);
					identityStore.set({ identity, loading: false, error: null });
				}
			} else {
				console.log('[layout] No identity — checking other tabs...');
				// Try to get identity from another tab
				requestIdentityFromTabs();
				await new Promise<void>((resolve) => {
					const unsub = identityStore.subscribe((state) => {
						if (state.identity) {
							unsub();
							resolve();
						}
					});
					setTimeout(() => { unsub(); resolve(); }, 300);
				});
				console.log('[layout] Tab check done');

				// Check if another tab provided it
				const fromTab = restoreIdentityFromSession();
				if (fromTab) {
					console.log('[layout] Got identity from tab');
					const registered = await ensureRegistered(fromTab);
					if (registered) {
						identityStore.set({ identity: fromTab, loading: false, error: null });
					} else {
						identityStore.set({ identity: null, loading: false, error: null });
						const path = page.url.pathname;
						if (!path.startsWith('/setup') && !path.startsWith('/invite')) {
							checked = true;
							goto('/setup');
							return;
						}
					}
				} else {
					console.log('[layout] No identity from tabs — redirecting to setup');
					identityStore.set({ identity: null, loading: false, error: null });
					// No identity — redirect to setup unless already there
					const path = page.url.pathname;
					if (!path.startsWith('/setup') && !path.startsWith('/invite')) {
						checked = true;
						goto('/setup');
						return;
					}
				}
			}
		} catch (e) {
			console.error('[layout] Identity load failed:', e);
			identityStore.set({ identity: null, loading: false, error: 'failed to load identity' });
		}
		console.log('[layout] checked = true');
		checked = true;

		// Check if current user is flagged + count invitations
		const id = $identityStore.identity;
		if (id) {
			// Initialize chat (WS + polling) early so notifications work on all pages
			await initChat();

			// Register service worker (no auto-prompt — user enables in settings)
			await initNotifications();

			try {
				const status = await getFlagStatus(id.did);
				throttleLevel = status.level;
			} catch {}
			try {
				const [dmInvs, groupInvs, adminJoinReqs] = await Promise.all([
					getDMInvitations(id.did),
					listPendingInvites(id.did),
					listMyAdminJoinRequests(id.did),
				]);
				const incomingDMs = dmInvs.filter(inv => inv.recipientDid === id.did);
				requestCountStore.set(incomingDMs.length + groupInvs.length + adminJoinReqs.length);
			} catch {}
		}
	});

	/**
	 * Ensure the identity is registered on the server (re-registers if DB was wiped).
	 * If server has no profile for this DID, return false so caller can redirect to setup.
	 */
	async function ensureRegistered(identity: Identity): Promise<boolean> {
		try {
			const profile = await getProfile(identity.did);
			// Profile exists — update keys in case they changed
			try {
				await register(
					identity.did,
					profile.displayName,
					encodeBase64(identity.publicKey),
					encodeBase64(identity.boxPublicKey)
				);
			} catch {}
			return true;
		} catch (e) {
			// Distinguish 404 (profile missing) from network errors (server down)
			const msg = e instanceof Error ? e.message : '';
			if (msg.includes('404') || msg.toLowerCase().includes('not found')) {
				// Profile doesn't exist — need to go through setup
				return false;
			}
			// Network error — assume we're registered, chat will reconnect later
			return true;
		}
	}

	// --- Email subscribe bar (always visible) ---
	let barEmail = $state('');
	let barOptIn = $state(false);
	let barSubscribing = $state(false);
	let barSubscribed = $state(false);
	let barSuccess = $state(false);

	async function handleBarSubscribe() {
		if (!barEmail.trim() || !barOptIn) return;
		barSubscribing = true;
		try {
			const did = $identityStore.identity?.did;
			await subscribeNewsletter(barEmail.trim(), 'User', did);
			barSuccess = true;
			setTimeout(() => { barSubscribed = true; }, 2000);
		} catch {}
		barSubscribing = false;
	}

	// --- Email subscribe popup (after delay) ---
	let showEmailPopup = $state(false);
	let popupEmail = $state('');
	let popupSubscribing = $state(false);
	let popupSubscribed = $state(false);
	const POPUP_DISMISSED_KEY = 'email-popup-dismissed';

	$effect(() => {
		if (typeof window === 'undefined') return;
		if (localStorage.getItem(POPUP_DISMISSED_KEY)) return;
		if (!$identityStore.identity) return;
		if (barSubscribed) return;
		const timer = setTimeout(() => { showEmailPopup = true; }, 60000);
		return () => clearTimeout(timer);
	});

	function dismissPopup() {
		showEmailPopup = false;
		localStorage.setItem(POPUP_DISMISSED_KEY, '1');
	}

	async function handlePopupSubscribe() {
		if (!popupEmail.trim()) return;
		popupSubscribing = true;
		try {
			const did = $identityStore.identity?.did;
			await subscribeNewsletter(popupEmail.trim(), 'User', did);
			popupSubscribed = true;
			showEmailPopup = false;
			setTimeout(() => { popupDismissed = true; localStorage.setItem(POPUP_DISMISSED_KEY, '1'); }, 2000);
		} catch {}
		popupSubscribing = false;
	}
</script>

<div class="app" class:has-nav={showNav} class:has-email-bar={showNav && !barSubscribed}>
	{#if showOffline}
		<div class="offline-banner">connecting to server...</div>
	{/if}
	{#if throttleLevel === 'throttled'}
		<div class="throttle-banner">
			your account is restricted. messages limited to 1/min. <a href="/settings">appeal</a>
		</div>
	{:else if throttleLevel === 'hidden'}
		<div class="throttle-banner hidden-banner">
			your profile is hidden from discovery. <a href="/settings">appeal</a>
		</div>
	{/if}
	<main>
		{#if !checked}
			<div class="loading-screen">
				<p class="status">loading...</p>
			</div>
		{:else}
			{@render children()}
		{/if}
	</main>
	{#if showNav && !barSubscribed}
		<div class="email-bar">
			{#if barSuccess}
				<span class="email-bar-done">subscribed</span>
			{:else}
				<input
					type="email"
					class="eb-input"
					bind:value={barEmail}
					placeholder="email"
					onkeydown={(e) => { if (e.key === 'Enter' && barOptIn && barEmail.trim()) handleBarSubscribe(); }}
				/>
				<button class="eb-btn" onclick={handleBarSubscribe} disabled={barSubscribing || !barEmail.trim() || !barOptIn}>
					{barSubscribing ? '...' : 'subscribe'}
				</button>
				<label class="eb-label">
					<input type="checkbox" class="eb-check" bind:checked={barOptIn} />
					<span class="eb-text">project updates</span>
				</label>
			{/if}
		</div>
	{/if}
	{#if showNav}
		<nav class="bottom-nav">
			<a href="/grid" class="nav-item" class:active={activeNav === 'grid'}>
				<span class="nav-label">nearby</span>
			</a>
			<a href="/chat" class="nav-item" class:active={activeNav === 'chat'}>
				<span class="nav-label">messages</span>
				{#if totalUnread > 0}
					<span class="nav-badge">{totalUnread}</span>
				{/if}
			</a>
			<a href="/profile/edit" class="nav-item" class:active={activeNav === 'profile'}>
				<span class="nav-label">profile</span>
			</a>
			<a href="https://cryptpad.fr/form/#/2/form/view/44z61IFZ7azDQnYRFB5RsGOlP8n29vV2CpfU7PQe2ow/" target="_blank" rel="noopener" class="nav-report"><span class="nav-report-full">report</span><span class="nav-report-short">?</span></a>
		</nav>
	{/if}
</div>

{#if showEmailPopup}
	<div class="popup-overlay">
		<div class="popup-card" onclick={(e) => e.stopPropagation()}>
			<button class="popup-close" onclick={dismissPopup}>&times;</button>
			{#if popupSubscribed}
				<div class="popup-success">subscribed!</div>
			{:else}
				<div class="popup-title">enjoying the app?</div>
				<div class="popup-subtitle">subscribe to project updates in case you lose your identity</div>
				<input
					type="email"
					class="popup-email"
					bind:value={popupEmail}
					placeholder="you@example.com"
					onkeydown={(e) => { if (e.key === 'Enter') handlePopupSubscribe(); }}
				/>
				<button class="popup-btn" onclick={handlePopupSubscribe} disabled={popupSubscribing || !popupEmail.trim()}>
					{popupSubscribing ? 'subscribing...' : 'subscribe'}
				</button>
				<button class="popup-dismiss" onclick={dismissPopup}>no thanks</button>
			{/if}
		</div>
	</div>
{/if}

<style>
	.app {
		display: flex;
		flex-direction: column;
		min-height: 100vh;
		min-height: 100dvh;
		max-width: 600px;
		margin: 0 auto;
		padding: 0 16px;
		padding-top: max(12px, var(--safe-top));
		padding-left: max(16px, var(--safe-left));
		padding-right: max(16px, var(--safe-right));
	}
	.app.has-nav {
		padding-bottom: calc(var(--nav-height) + var(--safe-bottom) + 8px);
	}
	.app.has-email-bar {
		--email-bar-height: var(--nav-height);
		padding-bottom: calc(var(--nav-height) * 2 + var(--safe-bottom) + 8px);
	}
	main {
		flex: 1;
		display: flex;
		flex-direction: column;
		padding: 0 0 16px;
		min-height: 0;
	}

	/* Bottom navigation */
	.bottom-nav {
		position: fixed;
		bottom: 0;
		left: 0;
		right: 0;
		height: calc(var(--nav-height) + var(--safe-bottom));
		padding-bottom: var(--safe-bottom);
		background: var(--bg);
		border-top: 1px solid var(--border);
		display: flex;
		align-items: center;
		justify-content: center;
		z-index: 100;
	}
	.nav-item {
		display: flex;
		align-items: center;
		justify-content: center;
		height: var(--nav-height);
		padding: 0 24px;
		text-decoration: none;
		color: var(--text-muted);
		transition: color 0.1s;
		position: relative;
	}
	@media (hover: hover) {
		.nav-item:hover {
			color: var(--text);
			text-decoration: none;
		}
	}
	.nav-item.active {
		color: var(--white);
	}
	.nav-item.active::before {
		content: '';
		position: absolute;
		top: 0;
		left: 50%;
		transform: translateX(-50%);
		width: 24px;
		height: 2px;
		background: var(--white);
	}
	.nav-label {
		font-size: 14px;
		font-weight: 400;
		letter-spacing: 0.01em;
	}
	.nav-badge {
		background: var(--white);
		color: var(--bg);
		font-size: 10px;
		font-weight: 600;
		padding: 2px 4px;
		margin-left: 6px;
		line-height: 1;
	}
	.nav-report {
		position: absolute;
		right: 12px;
		font-size: 11px;
		color: var(--text-tertiary);
		text-decoration: none;
		padding: 4px 6px;
	}
	.nav-report-short {
		display: none;
	}
	@media (max-width: 480px) {
		.nav-report-full {
			display: none;
		}
		.nav-report-short {
			display: inline;
		}
	}

	.offline-banner {
		font-size: 12px;
		color: var(--text-muted);
		padding: 6px 12px;
		border: 1px solid var(--border);
		margin-bottom: 8px;
		text-align: center;
	}
	.throttle-banner {
		font-size: 12px;
		color: var(--text-muted);
		padding: 8px 12px;
		border: 1px solid var(--border);
		margin-bottom: 8px;
		line-height: 1.4;
	}
	.throttle-banner a {
		color: var(--text);
		text-decoration: underline;
	}
	.hidden-banner {
		border-color: var(--text-muted);
	}

	.loading-screen {
		display: flex;
		align-items: center;
		justify-content: center;
		min-height: 60vh;
	}
	.status {
		color: var(--text-muted);
		font-size: 14px;
	}

	/* Email subscribe bar */
	.email-bar {
		position: fixed;
		bottom: calc(var(--nav-height) + var(--safe-bottom));
		left: 50%;
		transform: translateX(-50%);
		width: 100%;
		max-width: 600px;
		background: var(--bg, #0c0c0c);
		border-top: 1px solid var(--border, #333);
		height: var(--nav-height);
		display: flex;
		align-items: center;
		padding: 0 16px;
		box-sizing: border-box;
		gap: 8px;
		z-index: 99;
	}
	.eb-input {
		flex: 1;
		min-width: 0;
		height: 28px;
		padding: 0 2px;
		border: none;
		border-bottom: 1px solid var(--border, #333);
		border-radius: 0;
		background: transparent;
		color: var(--text-primary, #e0e0e0);
		font-family: var(--font-mono, monospace);
		font-size: 12px;
		box-sizing: border-box;
		outline: none;
		transition: border-color 150ms;
	}
	.eb-input:focus {
		border-bottom-color: var(--text-primary, #e0e0e0);
	}
	.eb-input::placeholder {
		color: var(--text-muted, #555);
		font-family: var(--font-mono, monospace);
	}
	.eb-label {
		display: flex;
		flex-direction: row;
		align-items: center;
		gap: 6px;
		cursor: pointer;
		flex-shrink: 0;
		min-width: 0;
	}
	.eb-check {
		-webkit-appearance: none;
		appearance: none;
		width: 14px;
		height: 14px;
		min-width: 14px;
		min-height: 14px;
		max-width: 14px;
		max-height: 14px;
		border: 1px solid var(--text-muted, #888);
		border-radius: 0;
		background: transparent;
		cursor: pointer;
		position: relative;
		flex-shrink: 0;
		margin: 0;
		padding: 0;
	}
	.eb-check:checked::after {
		content: '\2713';
		position: absolute;
		top: 50%;
		left: 50%;
		transform: translate(-50%, -50%);
		font-size: 10px;
		color: var(--text-primary, #e0e0e0);
		line-height: 1;
	}
	.eb-text {
		font-family: var(--font-mono, monospace);
		font-size: 11px;
		color: var(--text-muted, #888);
		letter-spacing: -0.01em;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.eb-btn {
		flex-shrink: 0;
		background: transparent;
		border: 1px solid var(--border, #333);
		border-radius: 0;
		padding: 0px 5px;
		font-family: var(--font-mono, monospace);
		font-size: 10px;
		line-height: 1.4;
		letter-spacing: 0.04em;
		color: var(--text-muted, #555);
		cursor: pointer;
		transition: border-color 150ms, color 150ms;
	}
	.eb-btn:not(:disabled) {
		color: var(--text-primary, #e0e0e0);
		border-color: var(--text-muted, #888);
	}
	.eb-btn:hover:not(:disabled) {
		border-color: var(--text-primary, #e0e0e0);
	}
	.eb-btn:disabled {
		cursor: default;
		opacity: 0.4;
	}
	.email-bar-done {
		font-family: var(--font-mono, monospace);
		font-size: 12px;
		color: var(--text-muted, #888);
	}

	/* Email subscribe popup */
	.popup-overlay {
		position: fixed;
		inset: 0;
		background: rgba(0, 0, 0, 0.6);
		z-index: 9999;
		display: flex;
		align-items: center;
		justify-content: center;
		padding: 24px;
	}
	.popup-card {
		background: var(--bg, #0c0c0c);
		border: 1px solid var(--border, #333);
		border-radius: 0;
		padding: 24px 20px;
		max-width: 320px;
		width: 100%;
		position: relative;
		text-align: center;
	}
	.popup-close {
		position: absolute;
		top: 8px;
		right: 10px;
		background: none;
		border: none;
		color: var(--text-muted, #888);
		font-family: var(--font-mono, monospace);
		font-size: 18px;
		cursor: pointer;
		padding: 4px 8px;
	}
	.popup-title {
		font-family: var(--font-mono, monospace);
		font-size: 14px;
		font-weight: 400;
		color: var(--text-primary, #e0e0e0);
		margin-bottom: 6px;
	}
	.popup-subtitle {
		font-family: var(--font-mono, monospace);
		font-size: 12px;
		color: var(--text-muted, #888);
		margin-bottom: 16px;
		line-height: 1.5;
	}
	.popup-email {
		width: 100%;
		padding: 0 2px;
		height: 28px;
		border: none;
		border-bottom: 1px solid var(--border, #333);
		border-radius: 0;
		background: transparent;
		color: var(--text-primary, #e0e0e0);
		font-family: var(--font-mono, monospace);
		font-size: 12px;
		margin-bottom: 16px;
		box-sizing: border-box;
		outline: none;
		transition: border-color 150ms;
	}
	.popup-email:focus {
		border-bottom-color: var(--text-primary, #e0e0e0);
	}
	.popup-email::placeholder {
		color: var(--text-muted, #555);
		font-family: var(--font-mono, monospace);
	}
	.popup-btn {
		width: 100%;
		padding: 6px;
		background: transparent;
		color: var(--text-muted, #888);
		border: 1px solid var(--border, #333);
		border-radius: 0;
		font-family: var(--font-mono, monospace);
		font-size: 11px;
		letter-spacing: 0.04em;
		cursor: pointer;
		margin-bottom: 10px;
		transition: border-color 150ms, color 150ms;
	}
	.popup-btn:hover:not(:disabled) {
		border-color: var(--text-primary, #e0e0e0);
		color: var(--text-primary, #e0e0e0);
	}
	.popup-btn:disabled {
		opacity: 0.4;
	}
	.popup-dismiss {
		background: none;
		border: none;
		color: var(--text-muted, #555);
		font-family: var(--font-mono, monospace);
		font-size: 11px;
		cursor: pointer;
		padding: 4px;
	}
	.popup-success {
		font-family: var(--font-mono, monospace);
		font-size: 12px;
		color: var(--text-muted, #888);
		padding: 16px 0;
	}
</style>
