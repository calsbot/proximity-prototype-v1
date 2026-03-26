import { Hono } from 'hono';
import { db } from '../db';
import { profiles, blocks, flagThrottles } from '../db/schema';
import { eq, and, sql } from 'drizzle-orm';
import { nanoid } from 'nanoid';

export const profileRoutes = new Hono();

/**
 * GET /profiles/discover?cells=hash1,hash2,...&requesterDid=...
 * Returns profiles in the requested geohash cells.
 * Filters out blocked users if requesterDid is provided.
 */
profileRoutes.get('/discover', async (c) => {
	const cellsParam = c.req.query('cells');
	const requesterDid = c.req.query('requesterDid');
	const limit = Math.min(parseInt(c.req.query('limit') ?? '50', 10) || 50, 200);
	const offset = parseInt(c.req.query('offset') ?? '0', 10) || 0;

	if (!cellsParam) {
		return c.json({ error: 'cells parameter required' }, 400);
	}

	const cells = cellsParam.split(',').map(s => s.trim()).filter(Boolean);
	if (cells.length === 0 || cells.length > 100) {
		return c.json({ error: 'Provide 1-100 cells' }, 400);
	}

	// Get blocked DIDs for the requester
	let blockedDids: Set<string> = new Set();
	if (requesterDid) {
		const blockRows = await db.select({ blockedDid: blocks.blockedDid })
			.from(blocks)
			.where(eq(blocks.blockerDid, requesterDid))
			.all();
		blockedDids = new Set(blockRows.map(b => b.blockedDid));

		// Also get users who blocked the requester (mutual block)
		const reverseBlockRows = await db.select({ blockerDid: blocks.blockerDid })
			.from(blocks)
			.where(eq(blocks.blockedDid, requesterDid))
			.all();
		for (const b of reverseBlockRows) blockedDids.add(b.blockerDid);
	}

	// Filter with SQL for stale/hidden, then match geohash cells in JS
	// SQL LIKE with 93+ OR conditions is too slow — but we can at least skip stale/hidden in SQL
	const staleThresholdSec = Math.floor((Date.now() - 30 * 24 * 60 * 60 * 1000) / 1000);
	const blockedArray = [...blockedDids];
	const blockedPlaceholders = blockedArray.length > 0 ? blockedArray.map(() => '?').join(',') : null;

	let query = `SELECT did, display_name, bio, age, box_public_key, avatar_media_id, avatar_key, avatar_nonce, instagram, profile_link, tags, profile_key, encrypted_fields, encrypted_fields_nonce, geohash_cells, last_seen
		FROM profiles
		WHERE geohash_cells IS NOT NULL
		AND last_seen > ?
		AND did NOT IN (SELECT did FROM flag_throttles WHERE level = 'hidden')`;
	const params: any[] = [staleThresholdSec];

	if (blockedPlaceholders) {
		query += ` AND did NOT IN (${blockedPlaceholders})`;
		params.push(...blockedArray);
	}

	const sqliteDb = (db as any).session?.client;
	const rawResults = sqliteDb.prepare(query).all(...params);

	// Build a Set for fast cell lookup
	const cellSet = new Set(cells);

	// Match geohash cells in JS (fast prefix matching)
	const matching = rawResults.filter((r: any) => {
		try {
			const profileCells: string[] = JSON.parse(r.geohash_cells);
			return profileCells.some(pc => cells.some(qc => pc.startsWith(qc) || qc.startsWith(pc)));
		} catch { return false; }
	}).map((r: any) => ({
		did: r.did,
		displayName: r.display_name,
		bio: r.bio,
		age: r.age,
		boxPublicKey: r.box_public_key,
		avatarMediaId: r.avatar_media_id,
		avatarKey: r.avatar_key,
		avatarNonce: r.avatar_nonce,
		instagram: r.instagram,
		profileLink: r.profile_link,
		tags: r.tags,
		profileKey: r.profile_key,
		encryptedFields: r.encrypted_fields,
		encryptedFieldsNonce: r.encrypted_fields_nonce,
		geohashCells: r.geohash_cells,
		lastSeen: r.last_seen,
	}));

	// Sort by geohash proximity (longest shared prefix = closest) then by lastSeen as tiebreaker
	// Higher-precision query cells (longer strings) are the requester's actual location
	const queryCellsByLength = [...cells].sort((a, b) => b.length - a.length);

	function proximityScore(profile: typeof matching[0]): number {
		try {
			const profileCells: string[] = JSON.parse(profile.geohashCells!);
			let best = 0;
			for (const pc of profileCells) {
				for (const qc of queryCellsByLength) {
					// Count shared prefix length
					const minLen = Math.min(pc.length, qc.length);
					let shared = 0;
					for (let i = 0; i < minLen; i++) {
						if (pc[i] === qc[i]) shared++;
						else break;
					}
					if (shared > best) best = shared;
					// Early exit — can't do better than this query cell's length
					if (best >= qc.length) return best;
				}
			}
			return best;
		} catch { return 0; }
	}

	// Pre-compute scores to avoid re-calculating during sort
	const scores = new Map<string, number>();
	for (const m of matching) scores.set(m.did, proximityScore(m));

	matching.sort((a, b) => {
		const scoreDiff = (scores.get(b.did) ?? 0) - (scores.get(a.did) ?? 0);
		if (scoreDiff !== 0) return scoreDiff;
		// Tiebreak by lastSeen descending
		const aMs = a.lastSeen instanceof Date ? a.lastSeen.getTime() : Number(a.lastSeen ?? 0) * 1000;
		const bMs = b.lastSeen instanceof Date ? b.lastSeen.getTime() : Number(b.lastSeen ?? 0) * 1000;
		return bMs - aMs;
	});

	const total = matching.length;
	const page = matching.slice(offset, offset + limit);

	const results = page.map(p => {
		const profileCells: string[] = JSON.parse(p.geohashCells!);
		const matchedCell = profileCells.find(pc => cells.some(qc => pc.startsWith(qc) || qc.startsWith(pc))) ?? profileCells[0];
		return {
			did: p.did,
			displayName: p.displayName,
			bio: p.bio,
			age: p.age,
			boxPublicKey: p.boxPublicKey,
			avatarMediaId: p.avatarMediaId,
			avatarKey: p.avatarKey,
			avatarNonce: p.avatarNonce,
			instagram: p.instagram,
			profileLink: p.profileLink,
			tags: p.tags ? JSON.parse(p.tags) : [],
			profileKey: p.profileKey,
			encryptedFields: p.encryptedFields,
			encryptedFieldsNonce: p.encryptedFieldsNonce,
			geohashCell: matchedCell,
			lastSeen: p.lastSeen
		};
	});

	return c.json({ profiles: results, total, limit, offset });
});

/**
 * POST /profiles/discover
 * Same as GET but accepts cells in JSON body (no URL length limit).
 */
profileRoutes.post('/discover', async (c) => {
	const body = await c.req.json();
	const cells: string[] = Array.isArray(body.cells) ? body.cells.map((s: string) => String(s).trim()).filter(Boolean) : [];
	const requesterDid = body.requesterDid;
	const limit = Math.min(parseInt(body.limit ?? '50', 10) || 50, 200);
	const offset = parseInt(body.offset ?? '0', 10) || 0;

	if (cells.length === 0) {
		return c.json({ error: 'cells required' }, 400);
	}

	// Reuse exact same logic as GET
	let blockedDids: Set<string> = new Set();
	if (requesterDid) {
		const blockRows = await db.select({ blockedDid: blocks.blockedDid })
			.from(blocks)
			.where(eq(blocks.blockerDid, requesterDid))
			.all();
		blockedDids = new Set(blockRows.map(b => b.blockedDid));
		const reverseBlockRows = await db.select({ blockerDid: blocks.blockerDid })
			.from(blocks)
			.where(eq(blocks.blockedDid, requesterDid))
			.all();
		for (const b of reverseBlockRows) blockedDids.add(b.blockerDid);
	}

	// Filter with SQL for stale/hidden, then match geohash cells in JS
	const staleThresholdSec = Math.floor((Date.now() - 30 * 24 * 60 * 60 * 1000) / 1000);
	const blockedArray = [...blockedDids];
	const blockedPlaceholders = blockedArray.length > 0 ? blockedArray.map(() => '?').join(',') : null;

	let query = `SELECT did, display_name, bio, age, box_public_key, avatar_media_id, avatar_key, avatar_nonce, instagram, profile_link, tags, profile_key, encrypted_fields, encrypted_fields_nonce, geohash_cells, last_seen
		FROM profiles
		WHERE geohash_cells IS NOT NULL
		AND last_seen > ?
		AND did NOT IN (SELECT did FROM flag_throttles WHERE level = 'hidden')`;
	const params: any[] = [staleThresholdSec];

	if (blockedPlaceholders) {
		query += ` AND did NOT IN (${blockedPlaceholders})`;
		params.push(...blockedArray);
	}

	const sqliteDb = (db as any).session?.client;
	const rawResults = sqliteDb.prepare(query).all(...params);

	const matching = rawResults.filter((r: any) => {
		try {
			const profileCells: string[] = JSON.parse(r.geohash_cells);
			return profileCells.some(pc => cells.some(qc => pc.startsWith(qc) || qc.startsWith(pc)));
		} catch { return false; }
	}).map((r: any) => ({
		did: r.did, displayName: r.display_name, bio: r.bio,
		age: r.age, boxPublicKey: r.box_public_key,
		avatarMediaId: r.avatar_media_id, avatarKey: r.avatar_key,
		avatarNonce: r.avatar_nonce, instagram: r.instagram,
		profileLink: r.profile_link, tags: r.tags,
		profileKey: r.profile_key, encryptedFields: r.encrypted_fields,
		encryptedFieldsNonce: r.encrypted_fields_nonce,
		geohashCells: r.geohash_cells, lastSeen: r.last_seen,
	}));

	const queryCellsByLength = [...cells].sort((a, b) => b.length - a.length);
	function proximityScore(profile: typeof matching[0]): number {
		try {
			const profileCells: string[] = JSON.parse(profile.geohashCells!);
			let best = 0;
			for (const pc of profileCells) {
				for (const qc of queryCellsByLength) {
					const minLen = Math.min(pc.length, qc.length);
					let shared = 0;
					for (let i = 0; i < minLen; i++) {
						if (pc[i] === qc[i]) shared++; else break;
					}
					if (shared > best) best = shared;
					if (best >= qc.length) return best;
				}
			}
			return best;
		} catch { return 0; }
	}

	const scores = new Map<string, number>();
	for (const m of matching) scores.set(m.did, proximityScore(m));
	matching.sort((a, b) => {
		const scoreDiff = (scores.get(b.did) ?? 0) - (scores.get(a.did) ?? 0);
		if (scoreDiff !== 0) return scoreDiff;
		const aMs = a.lastSeen instanceof Date ? a.lastSeen.getTime() : Number(a.lastSeen ?? 0) * 1000;
		const bMs = b.lastSeen instanceof Date ? b.lastSeen.getTime() : Number(b.lastSeen ?? 0) * 1000;
		return bMs - aMs;
	});

	const total = matching.length;
	const page = matching.slice(offset, offset + limit);
	const results = page.map(p => {
		const profileCells: string[] = JSON.parse(p.geohashCells!);
		const matchedCell = profileCells.find(pc => cells.some(qc => pc.startsWith(qc) || qc.startsWith(pc))) ?? profileCells[0];
		return {
			did: p.did, displayName: p.displayName, bio: p.bio, age: p.age,
			boxPublicKey: p.boxPublicKey, avatarMediaId: p.avatarMediaId,
			avatarKey: p.avatarKey, avatarNonce: p.avatarNonce,
			instagram: p.instagram, profileLink: p.profileLink,
			tags: p.tags ? JSON.parse(p.tags) : [],
			profileKey: p.profileKey, encryptedFields: p.encryptedFields,
			encryptedFieldsNonce: p.encryptedFieldsNonce,
			geohashCell: matchedCell, lastSeen: p.lastSeen
		};
	});

	return c.json({ profiles: results, total, limit, offset });
});

/**
 * GET /profiles/search?q=name&requesterDid=...
 * Search profiles by display name (case-insensitive substring match).
 */
profileRoutes.get('/search', async (c) => {
	const q = c.req.query('q')?.trim();
	const requesterDid = c.req.query('requesterDid');
	if (!q || q.length < 1) {
		return c.json([]);
	}

	let blockedDids: Set<string> = new Set();
	if (requesterDid) {
		const blockRows = await db.select({ blockedDid: blocks.blockedDid })
			.from(blocks)
			.where(eq(blocks.blockerDid, requesterDid))
			.all();
		blockedDids = new Set(blockRows.map(b => b.blockedDid));
		const reverseBlockRows = await db.select({ blockerDid: blocks.blockerDid })
			.from(blocks)
			.where(eq(blocks.blockedDid, requesterDid))
			.all();
		for (const b of reverseBlockRows) blockedDids.add(b.blockerDid);
	}

	const allProfiles = await db.select({
		did: profiles.did,
		displayName: profiles.displayName,
		boxPublicKey: profiles.boxPublicKey,
	}).from(profiles).all();

	const lowerQ = q.toLowerCase();
	const results = allProfiles.filter(p => {
		if (requesterDid && p.did === requesterDid) return false;
		if (blockedDids.has(p.did)) return false;
		return p.displayName.toLowerCase().includes(lowerQ);
	}).slice(0, 20);

	return c.json(results);
});

/**
 * GET /profiles/popular-tags
 */
profileRoutes.get('/popular-tags', async (c) => {
	const rows = await db.select({ tags: profiles.tags }).from(profiles).all();
	const counts = new Map<string, number>();
	for (const row of rows) {
		if (!row.tags) continue;
		try {
			const parsed = JSON.parse(row.tags) as string[];
			for (const t of parsed) {
				const lower = t.toLowerCase();
				counts.set(lower, (counts.get(lower) ?? 0) + 1);
			}
		} catch {}
	}
	const sorted = Array.from(counts.entries())
		.sort((a, b) => b[1] - a[1])
		.slice(0, 20)
		.map(([tag]) => tag);
	return c.json(sorted);
});

/**
 * GET /profiles/:did
 */
profileRoutes.get('/:did', async (c) => {
	const did = c.req.param('did');
	const profile = await db.select().from(profiles).where(eq(profiles.did, did)).get();

	if (!profile) {
		return c.json({ error: 'Profile not found' }, 404);
	}

	// Parse tags from JSON string for the response
	return c.json({
		...profile,
		tags: profile.tags ? JSON.parse(profile.tags) : [],
	});
});

/**
 * PUT /profiles/:did
 */
profileRoutes.put('/:did', async (c) => {
	const did = c.req.param('did');
	const body = await c.req.json<{
		displayName?: string;
		bio?: string;
		age?: number;
		tags?: string[];
		signedProfileBlob?: string;
		geohashCells?: string[];
		avatarMediaId?: string;
		avatarKey?: string;
		avatarNonce?: string;
		instagram?: string;
		profileLink?: string;
		profileKey?: string;
		encryptedFields?: string;
		encryptedFieldsNonce?: string;
	}>();

	if (body.age !== undefined && body.age !== null && body.age < 18) {
		return c.json({ error: 'Must be at least 18' }, 400);
	}

	await db.update(profiles).set({
		...(body.displayName && { displayName: body.displayName.toLowerCase() }),
		...(body.bio !== undefined && { bio: body.bio }),
		...(body.age !== undefined && { age: body.age }),
		...(body.tags !== undefined && { tags: JSON.stringify(body.tags) }),
		...(body.signedProfileBlob && { signedProfileBlob: body.signedProfileBlob }),
		...(body.geohashCells && { geohashCells: JSON.stringify(body.geohashCells) }),
		...(body.avatarMediaId && { avatarMediaId: body.avatarMediaId }),
		...(body.avatarKey !== undefined && { avatarKey: body.avatarKey }),
		...(body.avatarNonce !== undefined && { avatarNonce: body.avatarNonce }),
		...(body.instagram !== undefined && { instagram: body.instagram }),
		...(body.profileLink !== undefined && { profileLink: body.profileLink }),
		...(body.profileKey !== undefined && { profileKey: body.profileKey }),
		...(body.encryptedFields !== undefined && { encryptedFields: body.encryptedFields }),
		...(body.encryptedFieldsNonce !== undefined && { encryptedFieldsNonce: body.encryptedFieldsNonce }),
		lastSeen: new Date()
	}).where(eq(profiles.did, did));

	return c.json({ ok: true });
});

/**
 * DELETE /profiles/:did
 * Remove a profile from the server.
 */
profileRoutes.delete('/:did', async (c) => {
	const did = c.req.param('did');
	const sqliteDb = (db as any).$client;
	try {
		sqliteDb.exec('PRAGMA foreign_keys = OFF;');
		// Delete from every table that references this DID
		const escaped = did.replace(/'/g, "''");
		const tables = [
			`DELETE FROM group_members WHERE did = '${escaped}'`,
			`DELETE FROM group_invites WHERE inviter_did = '${escaped}' OR invitee_did = '${escaped}'`,
			`DELETE FROM blocks WHERE blocker_did = '${escaped}' OR blocked_did = '${escaped}'`,
			`DELETE FROM reports WHERE reporter_did = '${escaped}' OR reported_did = '${escaped}'`,
			`DELETE FROM encrypted_messages WHERE sender_did = '${escaped}' OR recipient_did = '${escaped}'`,
			`DELETE FROM key_packages WHERE did = '${escaped}'`,
			`DELETE FROM dm_invitations WHERE sender_did = '${escaped}' OR recipient_did = '${escaped}'`,
			`DELETE FROM dm_leaves WHERE did = '${escaped}'`,
			`DELETE FROM media WHERE uploader_did = '${escaped}'`,
			`DELETE FROM push_subscriptions WHERE did = '${escaped}'`,
			`DELETE FROM auth_challenges WHERE did = '${escaped}'`,
			`DELETE FROM sealed_messages WHERE sender_did = '${escaped}' OR recipient_did = '${escaped}'`,
			`DELETE FROM delivery_tokens WHERE did = '${escaped}'`,
			`DELETE FROM group_delivery_tokens WHERE did = '${escaped}'`,
			`DELETE FROM flags WHERE reported_did = '${escaped}' OR reporter_did = '${escaped}' OR flagger_did = '${escaped}' OR flagged_did = '${escaped}'`,
			`DELETE FROM flag_throttles WHERE did = '${escaped}'`,
			`DELETE FROM group_keys WHERE did = '${escaped}'`,
			`DELETE FROM profiles WHERE did = '${escaped}'`,
		];
		for (const sql of tables) {
			try { sqliteDb.exec(sql); } catch (e: any) { console.error(`[delete] Failed: ${sql.slice(0, 60)}...`, e.message); }
		}
		sqliteDb.exec('PRAGMA foreign_keys = ON;');
		console.log(`[delete] Account deleted: ${did.slice(-8)}`);
		return c.json({ ok: true });
	} catch (e: any) {
		console.error('[delete] Account deletion failed:', e);
		sqliteDb.exec('PRAGMA foreign_keys = ON;');
		return c.json({ error: e.message }, 500);
	}
});
