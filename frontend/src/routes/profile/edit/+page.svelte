<script lang="ts">
	import { identityStore } from '$lib/stores/identity';
	import { locationStore, refreshLocationIfGranted } from '$lib/stores/location';
	import { updateProfile, getProfile, uploadMedia, getMedia, getMediaBlob, listBlocks, unblockUser, subscribeNewsletter, getPopularTags, deleteProfile, BASE } from '$lib/api';
	import { encryptMedia, decryptMedia, fileToUint8Array, bytesToObjectUrl } from '$lib/crypto/media';
	import { loadIdentityFromStorage, downloadIdentityBackup, clearIdentityFromStorage } from '$lib/crypto/identity';
	import { clearIdentitySession, broadcastIdentityChange } from '$lib/stores/identity';
	import { encryptProfileFields, decryptProfileFields, generateProfileKey } from '$lib/crypto/profile';
	import { wsStatus } from '$lib/services/websocket';
	import ImageCropper from '$lib/components/ImageCropper.svelte';

	let displayName = $state('');
	let bio = $state('');
	let age = $state('');
	let tags = $state<string[]>([]);
	let tagInput = $state('');
	let popularTags = $state<string[]>([]);
	let saving = $state(false);
	let saved = $state(false);
	let error = $state('');
	let saveTimer: ReturnType<typeof setTimeout> | undefined;
	let initialLoad = $state(true);
	let profileKey = $state<string | null>(null); // base64 secretbox key from server

	// Photo upload
	let avatarUrl = $state<string | null>(null);
	let uploading = $state(false);
	let showCropper = $state(false);
	let cropFile = $state<File | null>(null);

	let myDid = $derived($identityStore.identity?.did);
	let identity = $derived($identityStore);
	let location = $derived($locationStore);
	let ws = $derived($wsStatus);
	let loaded = $state(false);

	// Settings sections
	let blockedUsers = $state<Array<{ blockedDid: string; createdAt: string }>>([]);
	let backupDownloaded = $state(false);
	let showIdentity = $state(false);
	let showLocation = $state(false);
	let showBlocked = $state(false);
	let confirmReset = $state(false);
	let resetting = $state(false);
	let confirmDelete = $state(false);
	let deleting = $state(false);
	let wantsUpdates = $state(false);
	let updateEmail = $state('');
	let subscribing = $state(false);
	let subscribed = $state(false);

	$effect(() => {
		const did = myDid;
		if (!did || loaded) return;
		loaded = true;
		(async () => {
			try {
				const profile = await getProfile(did);
				displayName = profile.displayName ?? '';
				profileKey = profile.profileKey ?? null;

				// Decrypt encrypted fields if key is available
				if (profile.encryptedFields && profile.encryptedFieldsNonce && profile.profileKey) {
					try {
						const fields = decryptProfileFields(profile.encryptedFields, profile.encryptedFieldsNonce, profile.profileKey);
						bio = fields.bio ?? '';
						age = fields.age ? String(fields.age) : '';
						tags = fields.tags ?? [];
					} catch {
						// Fallback to plaintext fields
						bio = profile.bio ?? '';
						age = profile.age ? String(profile.age) : '';
						tags = profile.tags ?? [];
					}
				} else {
					bio = profile.bio ?? '';
					age = profile.age ? String(profile.age) : '';
					tags = profile.tags ?? [];
				}

					// Mark initial load complete after a tick so auto-save doesn't fire
				setTimeout(() => { initialLoad = false; }, 100);

				if (profile.avatarMediaId && profile.avatarKey && profile.avatarNonce) {
					// Decrypt the encrypted avatar
					try {
						const encryptedBuf = await getMediaBlob(profile.avatarMediaId);
						const decrypted = decryptMedia(new Uint8Array(encryptedBuf), profile.avatarNonce, profile.avatarKey);
						avatarUrl = bytesToObjectUrl(decrypted, 'image/jpeg');
					} catch {
						avatarUrl = null;
					}
				} else if (profile.avatarMediaId) {
					// Legacy unencrypted avatar
					avatarUrl = `${BASE}/media/${profile.avatarMediaId}/blob`;
				}
			} catch {}

			// Load blocked users + popular tags
			try {
				blockedUsers = await listBlocks(did);
			} catch {}
			try {
				popularTags = await getPopularTags();
			} catch {}

			// Refresh location if permission already granted
			try {
				await refreshLocationIfGranted();
			} catch {}
		})();
	});

	// Auto-save on field changes (debounced)
	$effect(() => {
		// Track reactive deps
		const _name = displayName;
		const _bio = bio;
		const _age = age;
		const _tags = tags;

		// Skip the initial load — only save on user edits
		if (initialLoad) return;
		if (!myDid) return;

		clearTimeout(saveTimer);
		saveTimer = setTimeout(() => {
			autoSave();
		}, 800);
	});

	async function autoSave() {
		if (!myDid) return;
		if (age && parseInt(age) < 18) {
			error = 'you must be at least 18 to use this app';
			return;
		}
		saving = true;
		saved = false;
		error = '';

		try {
			// Generate profile key if we don't have one yet
			if (!profileKey) profileKey = generateProfileKey();

			const { encryptedFields, nonce } = encryptProfileFields(
				{ bio: bio.trim(), age: age ? parseInt(age) : null, tags },
				profileKey
			);

			await updateProfile(myDid, {
				displayName: displayName.trim().toLowerCase() || undefined,
				bio: bio.trim(),
				age: age ? parseInt(age) : undefined,
				tags,
				profileKey,
				encryptedFields,
				encryptedFieldsNonce: nonce,
			});
			saved = true;
			setTimeout(() => saved = false, 2000);
		} catch (e) {
			error = e instanceof Error ? e.message : 'failed to save';
		} finally {
			saving = false;
		}
	}

	let suggestedTags = $derived.by(() => {
		const q = tagInput.trim().toLowerCase();
		if (!q) return [];
		return popularTags
			.filter(t => t.includes(q) && !tags.includes(t))
			.slice(0, 5);
	});

	function addTag() {
		const t = tagInput.trim().toLowerCase();
		if (t && !tags.includes(t)) {
			tags = [...tags, t];
		}
		tagInput = '';
	}

	function removeTag(tag: string) {
		tags = tags.filter(t => t !== tag);
	}

	function handleTagKeydown(e: KeyboardEvent) {
		if (e.key === 'Enter' || e.key === ',') {
			e.preventDefault();
			addTag();
		}
		if (e.key === 'Backspace' && !tagInput && tags.length > 0) {
			tags = tags.slice(0, -1);
		}
	}

	function handleFileSelect(e: Event) {
		const target = e.target as HTMLInputElement;
		const file = target.files?.[0];
		if (!file || !myDid) return;

		if (!file.type.startsWith('image/')) {
			error = 'please select an image file';
			return;
		}
		if (file.size > 50 * 1024 * 1024) {
			error = 'image must be under 50MB';
			return;
		}

		cropFile = file;
		showCropper = true;
		error = '';
		target.value = '';
	}

	async function handleCrop(blob: Blob) {
		showCropper = false;
		cropFile = null;
		if (!myDid) return;

		uploading = true;
		error = '';

		try {
			// Encrypt the photo client-side before uploading
			const plainBytes = await fileToUint8Array(new File([blob], 'avatar.jpg', { type: 'image/jpeg' }));
			const { encryptedBlob, nonce, key } = encryptMedia(plainBytes);

			// Upload the encrypted blob (server never sees the plaintext)
			const encryptedFile = new Blob([encryptedBlob], { type: 'application/octet-stream' });
			const result = await uploadMedia(myDid, encryptedFile, 'image/jpeg');

			// Store the decryption key + nonce on the profile so others can decrypt
			await updateProfile(myDid, {
				avatarMediaId: result.mediaId,
				avatarKey: key,
				avatarNonce: nonce,
			});

			// Show the local unencrypted blob for immediate feedback
			avatarUrl = URL.createObjectURL(blob);
		} catch (e) {
			error = e instanceof Error ? e.message : 'upload failed';
		} finally {
			uploading = false;
		}
	}

	function handleCropCancel() {
		showCropper = false;
		cropFile = null;
	}

	async function handleUnblock(blockedDid: string) {
		if (!myDid) return;
		try {
			await unblockUser(myDid, blockedDid);
			blockedUsers = blockedUsers.filter(b => b.blockedDid !== blockedDid);
		} catch {}
	}

	async function handleSubscribe() {
		if (!updateEmail.trim()) return;
		subscribing = true;
		try {
			await subscribeNewsletter(updateEmail.trim(), displayName.trim() || 'User');
			subscribed = true;
			setTimeout(() => { subscribed = false; }, 2000);
		} catch {}
		subscribing = false;
	}

	async function handleBackup() {
		try {
			const id = await loadIdentityFromStorage();
			if (id) {
				downloadIdentityBackup(id);
				backupDownloaded = true;
				setTimeout(() => { backupDownloaded = false; }, 2000);
			}
		} catch {}
	}

	async function handleReset() {
		if (!confirmReset) {
			confirmReset = true;
			return;
		}
		resetting = true;
		try {
			await clearIdentityFromStorage();
			clearIdentitySession();
			// Delete all IndexedDB databases for a clean slate
			const dbs = await indexedDB.databases();
			for (const db of dbs) {
				if (db.name) indexedDB.deleteDatabase(db.name);
			}
			localStorage.clear();
			sessionStorage.clear();
			broadcastIdentityChange();
			window.location.href = '/setup';
		} catch (e) {
			console.error('Reset failed:', e);
			resetting = false;
		}
	}

	async function handleDeleteAccount() {
		if (!confirmDelete) {
			confirmDelete = true;
			return;
		}
		if (!myDid) return;
		deleting = true;
		try {
			// Delete profile and all data from server
			await deleteProfile(myDid);
			// Then clear local data
			await clearIdentityFromStorage();
			clearIdentitySession();
			const dbs = await indexedDB.databases();
			for (const db of dbs) {
				if (db.name) indexedDB.deleteDatabase(db.name);
			}
			localStorage.clear();
			sessionStorage.clear();
			broadcastIdentityChange();
			window.location.href = '/setup';
		} catch (e) {
			console.error('Delete account failed:', e);
			deleting = false;
		}
	}
</script>

{#if showCropper && cropFile}
	<ImageCropper file={cropFile} oncrop={handleCrop} oncancel={handleCropCancel} />
{/if}

<div class="page">
	<div class="page-top">
		<div class="page-header" style="justify-content: center; border: 1px solid var(--border);">
			<span class="page-title">edit profile</span>
		</div>
	</div>
	<!-- Profile edit card -->
	<div class="page-container" style="border-top: none;">
		<div class="page-content">
			<div class="avatar-section">
				{#if avatarUrl}
					<img src={avatarUrl} alt="avatar" class="avatar" />
				{:else}
					<div class="avatar-placeholder">?</div>
				{/if}
				<label class="upload-btn">
					<input type="file" accept="image/*" onchange={handleFileSelect} hidden />
					{uploading ? 'uploading...' : 'upload photo'}
				</label>
				<p class="text-caption" style="margin-top: 8px;">profiles (pic, display name, age, bio, tags) are not encrypted. be careful sharing sensitive information.</p>
				</div>

			<div class="fields">
				<label>
					<span>display name</span>
					<input type="text" bind:value={displayName} />
				</label>

				<label>
					<span>age</span>
					<input type="number" bind:value={age} min="18" max="120" />
				</label>

				<label>
					<span>bio</span>
					<textarea bind:value={bio} rows="3" placeholder="tell people about yourself"></textarea>
				</label>

				<div class="tag-section">
					<span class="tag-label">tags</span>
					<div class="tag-container">
						{#each tags as tag}
							<span class="tag-chip">
								{tag}
								<button class="tag-remove" onclick={() => removeTag(tag)}>x</button>
							</span>
						{/each}
						<input
							type="text"
							class="tag-input"
							bind:value={tagInput}
							onkeydown={handleTagKeydown}
							placeholder={tags.length === 0 ? 'looking for, fetishes, scene etc...' : ''}
						/>
					</div>
					{#if suggestedTags.length > 0}
						<div class="popular-tags">
							{#each suggestedTags as tag}
								<button class="popular-tag" onclick={() => { tags = [...tags, tag]; tagInput = ''; }}>{tag}</button>
							{/each}
						</div>
					{/if}
					<span class="text-caption">press enter or comma to add</span>
				</div>

				<div class="save-status">
					{#if saving}
						<span class="status-text">saving...</span>
					{:else if saved}
						<span class="status-text success">saved</span>
					{:else if error}
						<span class="status-text error">{error}</span>
					{/if}
				</div>

				<span class="text-caption">changes are autosaved</span>
			</div>
		</div>
	</div>

	<!-- Encrypted albums -->
	<div class="card">
		<div class="card-header">
			<span class="title">encrypted albums</span>
			<span class="coming-soon">coming soon</span>
		</div>
	</div>

	<!-- Email updates -->
	<div class="card">
		<div class="card-body email-section">
			<label class="checkbox-row">
				<input type="checkbox" bind:checked={wantsUpdates} />
				<span>subscribe to project updates</span>
			</label>
			{#if wantsUpdates}
				<input type="email" bind:value={updateEmail} placeholder="you@example.com" class="email-input" />
				<span class="text-caption">never linked to your account</span>
				<button class="btn-primary small" onclick={handleSubscribe} disabled={subscribing || !updateEmail.trim()}>
					{subscribing ? 'subscribing...' : subscribed ? 'subscribed!' : 'subscribe'}
				</button>
			{/if}
		</div>
	</div>

	<!-- Identity & backup -->
	<div class="card">
		<button class="card-header toggle-header" onclick={() => showIdentity = !showIdentity}>
			<span class="title">identity</span>
			<span class="chevron">{showIdentity ? '−' : '+'}</span>
		</button>
		{#if showIdentity}
			<div class="card-body">
				{#if identity.identity}
					<div class="info-row">
						<span class="info-label">did</span>
						<code class="info-value">{identity.identity.did}</code>
					</div>
					<div class="info-row">
						<span class="info-label">signing key</span>
						<span class="info-value">ed25519</span>
					</div>
					<div class="info-row">
						<span class="info-label">encryption key</span>
						<span class="info-value">x25519</span>
					</div>
					<div class="info-row">
						<span class="info-label">websocket</span>
						<span class="info-value">{ws}</span>
					</div>
				{:else}
					<p class="muted">no identity loaded</p>
				{/if}
				<div class="reset-row">
					<button class="btn-primary" onclick={handleBackup}>
						{backupDownloaded ? 'downloaded!' : 'download identity'}
					</button>
					<span class="reset-note">save your identity file — it can't be recovered if lost</span>
				</div>
				<div class="reset-row">
					<button onclick={handleReset} disabled={resetting}>
						{resetting ? 'removing...' : confirmReset ? 'tap again to confirm' : 'remove account from this browser'}
					</button>
					{#if confirmReset && !resetting}
						<span class="reset-note">this does not delete your account. you can restore it by importing your identity file.</span>
					{/if}
				</div>
			</div>
		{/if}
	</div>

	<!-- Location privacy -->
	<div class="card">
		<button class="card-header toggle-header" onclick={() => showLocation = !showLocation}>
			<span class="title">location privacy</span>
			<span class="chevron">{showLocation ? '−' : '+'}</span>
		</button>
		{#if showLocation}
			<div class="card-body">
				<div class="info-row">
					<span class="info-label">status</span>
					<span class="info-value">{location.permission}</span>
				</div>
				{#if location.geohash}
					<div class="info-row">
						<span class="info-label">precision</span>
						<span class="info-value">{location.precision} (~{location.precision === 6 ? '1.2km' : location.precision === 7 ? '150m' : '5km'})</span>
					</div>
					<div class="info-row">
						<span class="info-label">decoy cells</span>
						<span class="info-value">{location.queryCells.length}</span>
					</div>
					<p class="info-note">the server sees {location.queryCells.length} cells but can't tell which is&nbsp;yours.</p>
				{:else}
					<p class="info-note">location not active. visit the grid to&nbsp;enable.</p>
				{/if}
			</div>
		{/if}
	</div>

	<!-- Blocked users -->
	{#if blockedUsers.length > 0}
		<div class="card">
			<button class="card-header toggle-header" onclick={() => showBlocked = !showBlocked}>
				<span class="title">blocked users ({blockedUsers.length})</span>
				<span class="chevron">{showBlocked ? '−' : '+'}</span>
			</button>
			{#if showBlocked}
				<div class="card-body">
					{#each blockedUsers as blocked}
						<div class="info-row">
							<code class="info-value">{blocked.blockedDid.slice(0, 30)}...</code>
							<button class="small" onclick={() => handleUnblock(blocked.blockedDid)}>unblock</button>
						</div>
					{/each}
				</div>
			{/if}
		</div>
	{/if}

	<!-- Delete account -->
	<div class="card delete-account-card">
		<div class="card-body">
			<button class="delete-account-btn" onclick={handleDeleteAccount} disabled={deleting}>
				{deleting ? 'deleting...' : confirmDelete ? 'tap again to permanently delete' : 'delete your profile and data'}
			</button>
			{#if confirmDelete && !deleting}
				<span class="delete-account-note">this will permanently delete your profile, messages, and all data from the server. this cannot be undone.</span>
			{/if}
		</div>
	</div>
</div>

<style>
	.page {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	.page-top {
		position: sticky;
		top: 0;
		z-index: 20;
		background: var(--bg);
		margin-bottom: -12px;
	}
	/* Secondary cards (collapsible sections) */
	.card {
		border: 1px solid var(--border);
		border-radius: var(--radius);
		overflow: hidden;
	}
	.card-header {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 12px 16px;
		border-bottom: 1px solid var(--border);
	}
	.toggle-header {
		cursor: pointer;
		background: transparent;
		border: none;
		border-bottom: 1px solid var(--border);
		width: 100%;
		text-align: left;
		font-family: inherit;
		font-size: inherit;
		min-height: 48px;
		border-radius: 0;
	}
	@media (hover: hover) {
		.toggle-header:hover {
			background: var(--bg-hover);
		}
	}
	.chevron {
		margin-left: auto;
		color: var(--text-muted);
		font-size: 14px;
	}
	.coming-soon {
		margin-left: auto;
		color: var(--text-tertiary);
		font-size: 12px;
	}
	.title {
		color: var(--text-muted);
		font-size: 14px;
	}
	/* card-body for collapsible sections */
	.card-body {
		padding: 16px;
	}

	/* Avatar */
	.avatar-section {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 12px;
		margin-bottom: 16px;
	}
	.avatar {
		width: 80px;
		height: 107px;
		border-radius: var(--radius);
		object-fit: cover;
		border: 1px solid var(--border);
	}
	.avatar-placeholder {
		width: 80px;
		height: 107px;
		border-radius: var(--radius);
		border: 1px solid var(--border);
		display: flex;
		align-items: center;
		justify-content: center;
		color: var(--text-muted);
		font-size: 24px;
	}
	.upload-btn {
		cursor: pointer;
		border: 1px solid var(--border);
		padding: 12px 16px;
		border-radius: var(--radius);
		font-size: 14px;
		color: var(--text);
		transition: background 0.1s;
		min-height: 48px;
		display: flex;
		align-items: center;
		justify-content: center;
	}
	@media (hover: hover) {
		.upload-btn:hover {
			background: var(--bg-hover);
		}
	}
	/* photo-note and backup-note now use global .text-caption */

	/* Fields */
	.fields {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	label {
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
	label span {
		font-size: 14px;
		color: var(--text-muted);
	}
	textarea {
		resize: vertical;
	}
	.save-status {
		min-height: 18px;
	}
	.status-text {
		font-size: 14px;
		color: var(--text-muted);
	}
	.status-text.success {
		color: var(--text);
	}
	.status-text.error {
		color: var(--danger);
	}

	/* Info rows */
	.info-row {
		display: flex;
		justify-content: space-between;
		align-items: center;
		padding: 10px 0;
	}
	.info-label {
		color: var(--text-muted);
		font-size: 14px;
	}
	.info-value {
		font-size: 14px;
		max-width: 60%;
		text-align: right;
		word-break: break-all;
	}
	.info-note {
		margin-top: 12px;
		font-size: 12px;
		line-height: 1.5;
		color: var(--text-muted);
		border-top: 1px solid var(--border);
		padding-top: 12px;
	}
	.muted {
		color: var(--text-muted);
	}
	/* Tags */
	.tag-section {
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
	.tag-label {
		font-size: 14px;
		color: var(--text-muted);
	}
	.tag-container {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
		padding: 10px 12px;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		min-height: 44px;
		align-items: center;
	}
	.tag-chip {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		padding: 4px 10px;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		font-size: 13px;
		color: var(--text);
		line-height: 1.3;
	}
	.tag-remove {
		border: none;
		background: transparent;
		color: var(--text-muted);
		font-size: 11px;
		padding: 0 2px;
		cursor: pointer;
		min-height: auto;
		min-width: auto;
		line-height: 1;
	}
	@media (hover: hover) {
		.tag-remove:hover { color: var(--danger); }
	}
	.tag-input {
		border: none;
		outline: none;
		background: transparent;
		font-size: 14px;
		color: var(--text);
		flex: 1;
		min-width: 100px;
		padding: 0;
	}
	.tag-input::placeholder {
		color: var(--text-muted);
		opacity: 0.6;
	}
	.popular-tags {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
	}
	.popular-tag {
		padding: 4px 10px;
		font-size: 12px;
		border: 1px solid var(--border);
		border-radius: 0;
		background: transparent;
		color: var(--text-muted);
		cursor: pointer;
	}
	@media (hover: hover) {
		.popular-tag:hover {
			color: var(--text);
			border-color: var(--text-muted);
		}
	}
	.email-section {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.email-input {
		min-height: 40px;
		padding: 8px 12px;
		font-size: 14px;
	}
	.checkbox-row {
		flex-direction: row;
		align-items: center;
		gap: 8px;
	}
	.checkbox-row input[type="checkbox"] {
		-webkit-appearance: none;
		appearance: none;
		width: 18px;
		height: 18px;
		min-width: 18px;
		min-height: 18px;
		border: 1.5px solid var(--text-muted);
		border-radius: 0;
		background: transparent;
		cursor: pointer;
		position: relative;
	}
	.checkbox-row input[type="checkbox"]:checked {
		background: var(--white);
		border-color: var(--white);
	}
	.checkbox-row input[type="checkbox"]:checked::after {
		content: '✓';
		position: absolute;
		top: 50%;
		left: 50%;
		transform: translate(-50%, -50%);
		font-size: 13px;
		color: #000;
		line-height: 1;
	}
	.checkbox-row span {
		font-size: 14px;
		color: var(--text-muted);
	}
	.reset-row {
		margin-top: 16px;
		padding-top: 16px;
		border-top: 1px solid var(--border);
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.danger {
		background: #dc2626;
		color: white;
		border: none;
	}
	.danger:hover {
		background: #b91c1c;
	}
	.reset-note {
		font-size: 11px;
		color: var(--text-muted);
		line-height: 1.5;
	}
	.delete-account-card {
		margin-top: 24px;
	}
	.delete-account-btn {
		width: 100%;
		padding: 14px;
		background: #dc2626;
		color: #fff;
		border: none;
		font-size: 14px;
		font-weight: 600;
		cursor: pointer;
	}
	.delete-account-btn:disabled {
		opacity: 0.6;
	}
	.delete-account-note {
		display: block;
		margin-top: 8px;
		font-size: 11px;
		color: #dc2626;
		line-height: 1.5;
	}
</style>
