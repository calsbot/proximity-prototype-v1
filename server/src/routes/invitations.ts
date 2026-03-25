import { Hono } from 'hono';
import { db } from '../db';
import { dmInvitations, dmLeaves, blocks, profiles, encryptedMessages, groupMembers } from '../db/schema';
import { eq, and, or } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { wsClients } from '../index';

export const invitationRoutes = new Hono();

/**
 * POST /invitations/dm
 * Create a DM invitation (first contact with someone).
 * Includes sender profile snapshot + encrypted first message.
 */
invitationRoutes.post('/dm', async (c) => {
	const body = await c.req.json<{
		senderDid: string;
		recipientDid: string;
		groupId: string;
		senderDisplayName: string;
		senderAvatarMediaId?: string;
		senderAvatarKey?: string;
		senderAvatarNonce?: string;
		senderGeohashCell?: string;
		firstMessageCiphertext: string;
		firstMessageNonce: string;
		firstMessageEpoch: number;
		firstMessageDhPublicKey?: string;
		firstMessagePreviousCounter?: number;
	}>();

	if (!body.senderDid || !body.recipientDid || !body.groupId) {
		return c.json({ error: 'Missing required fields' }, 400);
	}

	// Check not blocked (either direction)
	const blocked = await db.select().from(blocks).where(
		and(eq(blocks.blockerDid, body.recipientDid), eq(blocks.blockedDid, body.senderDid))
	).get();
	if (blocked) {
		return c.json({ error: 'Cannot send invitation' }, 403);
	}
	const reverseBlocked = await db.select().from(blocks).where(
		and(eq(blocks.blockerDid, body.senderDid), eq(blocks.blockedDid, body.recipientDid))
	).get();
	if (reverseBlocked) {
		return c.json({ error: 'Cannot send invitation' }, 403);
	}

	// Check if sender and recipient share a group → auto-accept (no request needed)
	const senderGroups = await db.select({ groupId: groupMembers.groupId })
		.from(groupMembers).where(eq(groupMembers.did, body.senderDid)).all();
	const recipientGroups = await db.select({ groupId: groupMembers.groupId })
		.from(groupMembers).where(eq(groupMembers.did, body.recipientDid)).all();
	const senderGroupIds = new Set(senderGroups.map(g => g.groupId));
	// Exclude the DM's own groupId — it's not a "real" shared group
	const sharedGroupId = recipientGroups.find(g => senderGroupIds.has(g.groupId) && g.groupId !== body.groupId)?.groupId;
	const sharesGroup = !!sharedGroupId;
	console.log(`[invitations] sharesGroup check: sender=${body.senderDid.slice(-8)} groups=[${senderGroups.map(g => g.groupId.slice(0,8)).join(',')}] recipient=${body.recipientDid.slice(-8)} groups=[${recipientGroups.map(g => g.groupId.slice(0,8)).join(',')}] shared=${sharedGroupId?.slice(0,8) ?? 'none'}`);

	if (sharesGroup) {
		// Reconnect: purge ALL old messages for this group so ratchets start clean
		await db.delete(encryptedMessages).where(eq(encryptedMessages.groupId, body.groupId));
		console.log(`[invitations] Reconnect: purged old messages for group=${body.groupId}`);

		const id = nanoid();
		await db.insert(dmInvitations).values({
			id,
			senderDid: body.senderDid,
			recipientDid: body.recipientDid,
			groupId: body.groupId,
			senderDisplayName: body.senderDisplayName,
			senderAvatarMediaId: body.senderAvatarMediaId ?? null,
			senderAvatarKey: body.senderAvatarKey ?? null,
			senderAvatarNonce: body.senderAvatarNonce ?? null,
			senderGeohashCell: body.senderGeohashCell ?? null,
			firstMessageCiphertext: body.firstMessageCiphertext,
			firstMessageNonce: body.firstMessageNonce,
			firstMessageEpoch: body.firstMessageEpoch,
			firstMessageDhPublicKey: body.firstMessageDhPublicKey ?? null,
			firstMessagePreviousCounter: body.firstMessagePreviousCounter ?? null,
			status: 'accepted',
		});
		// Insert first message directly so it's available for polling
		if (body.firstMessageCiphertext) {
			await db.insert(encryptedMessages).values({
				id: nanoid(),
				groupId: body.groupId,
				senderDid: body.senderDid,
				recipientDid: body.recipientDid,
				epoch: body.firstMessageEpoch,
				ciphertext: body.firstMessageCiphertext,
				nonce: body.firstMessageNonce,
				dhPublicKey: body.firstMessageDhPublicKey ?? null,
				previousCounter: body.firstMessagePreviousCounter ?? null,
			});
		}
		// Clear any prior leave records
		await db.delete(dmLeaves).where(eq(dmLeaves.groupId, body.groupId));
		// Notify sender it was auto-accepted
		const senderWs = wsClients.get(body.senderDid);
		if (senderWs) {
			senderWs.send(JSON.stringify({ type: 'dm_accepted', groupId: body.groupId }));
		}
		// Notify recipient — use dm_reconnected so their client unmarks left/peerLeft
		// (NOT dm_accepted which resets sealed sender and causes ratchet desync)
		const recipientWs = wsClients.get(body.recipientDid);
		if (recipientWs) {
			recipientWs.send(JSON.stringify({
				type: 'dm_reconnected',
				groupId: body.groupId,
				senderDid: body.senderDid,
				senderDisplayName: body.senderDisplayName,
			}));
		}
		return c.json({ ok: true, id, autoAccepted: true });
	}

	// Check for existing pending invitation from same sender to same recipient
	const existing = await db.select().from(dmInvitations).where(
		and(
			eq(dmInvitations.senderDid, body.senderDid),
			eq(dmInvitations.recipientDid, body.recipientDid),
			eq(dmInvitations.status, 'pending')
		)
	).get();
	if (existing) {
		return c.json({ error: 'Invitation already pending' }, 409);
	}

	const id = nanoid();
	await db.insert(dmInvitations).values({
		id,
		senderDid: body.senderDid,
		recipientDid: body.recipientDid,
		groupId: body.groupId,
		senderDisplayName: body.senderDisplayName,
		senderAvatarMediaId: body.senderAvatarMediaId ?? null,
		senderAvatarKey: body.senderAvatarKey ?? null,
		senderAvatarNonce: body.senderAvatarNonce ?? null,
		senderGeohashCell: body.senderGeohashCell ?? null,
		firstMessageCiphertext: body.firstMessageCiphertext,
		firstMessageNonce: body.firstMessageNonce,
		firstMessageEpoch: body.firstMessageEpoch,
		firstMessageDhPublicKey: body.firstMessageDhPublicKey ?? null,
		firstMessagePreviousCounter: body.firstMessagePreviousCounter ?? null,
	});

	// Notify recipient in real-time so their badge updates
	const ws = wsClients.get(body.recipientDid);
	if (ws) {
		ws.send(JSON.stringify({ type: 'dm_invitation', senderDisplayName: body.senderDisplayName, groupId: body.groupId }));
	}

	return c.json({ ok: true, id });
});

/**
 * GET /invitations/dm?did=...
 * Get pending DM invitations for a recipient.
 */
invitationRoutes.get('/dm', async (c) => {
	const did = c.req.query('did');
	if (!did) return c.json({ error: 'did required' }, 400);

	const pending = await db.select().from(dmInvitations).where(
		and(
			or(eq(dmInvitations.recipientDid, did), eq(dmInvitations.senderDid, did)),
			eq(dmInvitations.status, 'pending')
		)
	).all();

	// Enrich with sender's boxPublicKey for crypto
	const results = [];
	for (const inv of pending) {
		const sender = await db.select({
			boxPublicKey: profiles.boxPublicKey,
		}).from(profiles).where(eq(profiles.did, inv.senderDid)).get();

		results.push({
			id: inv.id,
			senderDid: inv.senderDid,
			recipientDid: inv.recipientDid,
			groupId: inv.groupId,
			senderDisplayName: inv.senderDisplayName,
			senderAvatarMediaId: inv.senderAvatarMediaId,
			senderAvatarKey: inv.senderAvatarKey,
			senderAvatarNonce: inv.senderAvatarNonce,
			senderGeohashCell: inv.senderGeohashCell,
			senderBoxPublicKey: sender?.boxPublicKey ?? null,
			firstMessageCiphertext: inv.firstMessageCiphertext,
			firstMessageNonce: inv.firstMessageNonce,
			firstMessageEpoch: inv.firstMessageEpoch,
			firstMessageDhPublicKey: inv.firstMessageDhPublicKey,
			firstMessagePreviousCounter: inv.firstMessagePreviousCounter,
			createdAt: inv.createdAt,
		});
	}

	return c.json(results);
});

/**
 * POST /invitations/dm/:id/accept
 * Mark a DM invitation as accepted.
 */
invitationRoutes.post('/dm/:id/accept', async (c) => {
	const id = c.req.param('id');

	const inv = await db.select().from(dmInvitations).where(eq(dmInvitations.id, id)).get();
	if (!inv || inv.status !== 'pending') {
		return c.json({ error: 'Invalid invitation' }, 400);
	}

	await db.update(dmInvitations).set({ status: 'accepted' }).where(eq(dmInvitations.id, id));

	// Clear any DM leave records (reconnection case)
	await db.delete(dmLeaves).where(eq(dmLeaves.groupId, inv.groupId));

	// Purge old messages so ratchets start clean on reconnect
	await db.delete(encryptedMessages).where(eq(encryptedMessages.groupId, inv.groupId));
	console.log(`[invitations] Accept: purged old messages for group=${inv.groupId}`);

	// Now deliver the first message into encrypted_messages so the recipient gets it
	// Skip if empty ciphertext (reconnection request with no message)
	if (inv.firstMessageCiphertext) {
		await db.insert(encryptedMessages).values({
			id: nanoid(),
			groupId: inv.groupId,
			senderDid: inv.senderDid,
			recipientDid: inv.recipientDid,
			epoch: inv.firstMessageEpoch,
			ciphertext: inv.firstMessageCiphertext,
			nonce: inv.firstMessageNonce,
			dhPublicKey: inv.firstMessageDhPublicKey ?? null,
			previousCounter: inv.firstMessagePreviousCounter ?? null,
		});
	}

	// Notify the invitation sender via WebSocket that the DM was accepted
	const ws = wsClients.get(inv.senderDid);
	if (ws) {
		ws.send(JSON.stringify({ type: 'dm_accepted', groupId: inv.groupId }));
	}

	return c.json({ ok: true, groupId: inv.groupId });
});

/**
 * POST /invitations/dm/:id/decline
 * Decline a DM invitation without blocking (for "ignore").
 */
invitationRoutes.post('/dm/:id/decline', async (c) => {
	const id = c.req.param('id');

	const inv = await db.select().from(dmInvitations).where(eq(dmInvitations.id, id)).get();
	if (!inv || inv.status !== 'pending') {
		return c.json({ error: 'Invalid invitation' }, 400);
	}

	await db.update(dmInvitations).set({ status: 'declined' }).where(eq(dmInvitations.id, id));

	return c.json({ ok: true });
});

/**
 * POST /invitations/dm/:id/block
 * Block the sender and mark invitation as blocked.
 */
invitationRoutes.post('/dm/:id/block', async (c) => {
	const id = c.req.param('id');

	const inv = await db.select().from(dmInvitations).where(eq(dmInvitations.id, id)).get();
	if (!inv || inv.status !== 'pending') {
		return c.json({ error: 'Invalid invitation' }, 400);
	}

	await db.update(dmInvitations).set({ status: 'blocked' }).where(eq(dmInvitations.id, id));

	// Create block entry
	await db.insert(blocks).values({
		id: nanoid(),
		blockerDid: inv.recipientDid,
		blockedDid: inv.senderDid,
	});

	return c.json({ ok: true });
});

/**
 * POST /invitations/dm-leave
 * Record that a user left a DM conversation.
 */
invitationRoutes.post('/dm-leave', async (c) => {
	const { groupId, did } = await c.req.json<{ groupId: string; did: string }>();
	if (!groupId || !did) return c.json({ error: 'groupId and did required' }, 400);

	// Check not already recorded
	const existing = await db.select().from(dmLeaves).where(
		and(eq(dmLeaves.groupId, groupId), eq(dmLeaves.leaverDid, did))
	).get();
	if (!existing) {
		await db.insert(dmLeaves).values({ id: nanoid(), groupId, leaverDid: did });
	}

	// Notify the peer via WebSocket so they see it in real-time
	// Find the peer from a previous invitation for this groupId
	const inv = await db.select({ senderDid: dmInvitations.senderDid, recipientDid: dmInvitations.recipientDid })
		.from(dmInvitations)
		.where(eq(dmInvitations.groupId, groupId))
		.limit(1).all();
	if (inv.length > 0) {
		const peerDid = inv[0].senderDid === did ? inv[0].recipientDid : inv[0].senderDid;
		const ws = wsClients.get(peerDid);
		if (ws) {
			ws.send(JSON.stringify({ type: 'dm_peer_left', groupId, leaverDid: did }));
		}
	}

	return c.json({ ok: true });
});

/**
 * GET /invitations/dm-status?groupId=...
 * Get leave records for a DM conversation.
 */
invitationRoutes.get('/dm-status', async (c) => {
	const groupId = c.req.query('groupId');
	if (!groupId) return c.json({ error: 'groupId required' }, 400);

	const leaves = await db.select({
		leaverDid: dmLeaves.leaverDid,
		createdAt: dmLeaves.createdAt,
	}).from(dmLeaves).where(eq(dmLeaves.groupId, groupId)).all();

	return c.json(leaves);
});

/**
 * GET /invitations/dm-accepted?groupId=...
 * Check if a DM invitation has been accepted for a given groupId.
 */
invitationRoutes.get('/dm-accepted', async (c) => {
	const groupId = c.req.query('groupId');
	if (!groupId) return c.json({ error: 'groupId required' }, 400);

	// Return the LATEST accepted invitation (most recent reconnect)
	const accepted = await db.select({ id: dmInvitations.id, createdAt: dmInvitations.createdAt })
		.from(dmInvitations)
		.where(and(eq(dmInvitations.groupId, groupId), eq(dmInvitations.status, 'accepted')))
		.orderBy(dmInvitations.createdAt)
		.all();

	// Only return lastAcceptedAt if there are 2+ accepted invitations (meaning a reconnect happened)
	// A single accepted invitation is just the first-time DM — no key reset needed
	const latest = accepted.length >= 2 ? accepted[accepted.length - 1] : null;
	return c.json({
		accepted: accepted.length > 0,
		lastAcceptedAt: latest?.createdAt?.toISOString() ?? null,
	});
});

/**
 * DELETE /invitations/dm-leave
 * Clear leave records for a DM (when reconnecting).
 */
invitationRoutes.delete('/dm-leave', async (c) => {
	const { groupId } = await c.req.json<{ groupId: string }>();
	if (!groupId) return c.json({ error: 'groupId required' }, 400);

	await db.delete(dmLeaves).where(eq(dmLeaves.groupId, groupId));
	return c.json({ ok: true });
});
