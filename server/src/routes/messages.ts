import { Hono } from 'hono';
import { db } from '../db';
import { encryptedMessages, groupMembers, groups, deliveryTokens, sealedMessages, groupDeliveryTokens, flagThrottles, dmLeaves, dmInvitations, profiles } from '../db/schema';
import { eq, and, gte, desc, or } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { wsClients } from '../index';
import { sendPushNotification } from './push';

export const messageRoutes = new Hono();

/** SHA-256 hex hash using Bun's built-in crypto. */
function sha256Hex(input: string): string {
	const hasher = new Bun.CryptoHasher('sha256');
	hasher.update(input);
	return hasher.digest('hex');
}

/**
 * POST /messages
 * Store an encrypted message. Server cannot read the content.
 */
messageRoutes.post('/', async (c) => {
	const body = await c.req.json<{
		groupId: string;
		senderDid: string;
		recipientDid: string;
		epoch: number;
		ciphertext: string; // base64
		nonce: string; // base64
		dhPublicKey?: string; // base64 — Double Ratchet header
		previousCounter?: number; // Double Ratchet header
	}>();

	// Rate-limit throttled users (1 msg/min)
	const throttle = await db.select().from(flagThrottles).where(eq(flagThrottles.did, body.senderDid)).get();
	if (throttle && (throttle.level === 'throttled' || throttle.level === 'hidden')) {
		const oneMinAgo = new Date(Date.now() - 60 * 1000);
		const recentMsg = await db.select({ id: encryptedMessages.id })
			.from(encryptedMessages)
			.where(and(eq(encryptedMessages.senderDid, body.senderDid), gte(encryptedMessages.createdAt, oneMinAgo)))
			.limit(1)
			.all();
		if (recentMsg.length > 0) {
			return c.json({ error: 'Rate limited' }, 429);
		}
	}

	// Reject messages from non-members of actual groups (skip for 1-to-1 DM conversations)
	const group = await db.select().from(groups).where(eq(groups.id, body.groupId)).get();
	if (group) {
		const isMember = await db.select()
			.from(groupMembers)
			.where(and(eq(groupMembers.groupId, body.groupId), eq(groupMembers.did, body.senderDid)))
			.get();
		if (!isMember) {
			return c.json({ error: 'Not a group member' }, 403);
		}
	}

	// Block messages in DM conversations where either party has left
	if (!group) {
		const leaveRecord = await db.select().from(dmLeaves).where(eq(dmLeaves.groupId, body.groupId)).limit(1).all();
		if (leaveRecord.length > 0) {
			return c.json({ error: 'Conversation ended — send a new request to reconnect' }, 403);
		}

		// Block messages for DMs with pending (unaccepted) invitation — forces proper invitation flow.
		// Only blocks if a pending invitation exists; allows messages when no invitation record exists
		// (backwards compat with pre-invitation DMs) or when invitation is already accepted.
		const pendingInvite = await db.select({ id: dmInvitations.id }).from(dmInvitations).where(
			and(eq(dmInvitations.groupId, body.groupId), eq(dmInvitations.status, 'pending'))
		).limit(1).get();
		if (pendingInvite) {
			return c.json({ error: 'DM invitation pending — message blocked until accepted' }, 403);
		}
	}

	const id = nanoid();
	const createdAt = new Date();
	await db.insert(encryptedMessages).values({
		id,
		groupId: body.groupId,
		senderDid: body.senderDid,
		recipientDid: body.recipientDid,
		epoch: body.epoch,
		ciphertext: body.ciphertext,
		nonce: body.nonce,
		dhPublicKey: body.dhPublicKey ?? null,
		previousCounter: body.previousCounter ?? null,
	});

	// For DMs: relay via WebSocket for real-time delivery (includes DB id for proper dedup).
	// Groups have their own WS relay (group_message / sealed_group_message) so skip here.
	if (!group) {
		const recipientWs = wsClients.get(body.recipientDid);
		if (recipientWs) {
			recipientWs.send(JSON.stringify({
				type: 'message',
				id,
				groupId: body.groupId,
				senderDid: body.senderDid,
				recipientDid: body.recipientDid,
				epoch: body.epoch,
				ciphertext: body.ciphertext,
				nonce: body.nonce,
				dhPublicKey: body.dhPublicKey ?? null,
				previousCounter: body.previousCounter ?? null,
				createdAt: createdAt.toISOString(),
			}));
		} else {
			// Recipient offline — send push notification
			const senderProfile = await db.select({ displayName: profiles.displayName })
				.from(profiles).where(eq(profiles.did, body.senderDid)).get();
			sendPushNotification(body.recipientDid, {
				title: senderProfile?.displayName ?? 'New message',
				body: 'You have a new message',
				tag: `msg-${body.groupId || 'dm'}`,
				data: { url: body.groupId ? `/chat/${body.groupId}` : '/chat' },
			}).catch(() => {});
		}
	}

	return c.json({ ok: true, id });
});

/**
 * GET /messages?did=...&since=timestamp
 * Fetch encrypted messages for a DID since a given time.
 * Returns { messages: [...], sealed: [...] } so client gets both types.
 */
messageRoutes.get('/', async (c) => {
	const did = c.req.query('did');
	const sinceParam = c.req.query('since');

	if (!did) {
		return c.json({ error: 'did parameter required' }, 400);
	}

	const since = sinceParam ? new Date(sinceParam) : new Date(0);

	// Find groupIds with pending DM invitations — these shouldn't appear in messages
	// until the invitation is accepted
	const pendingInvites = await db.select({ groupId: dmInvitations.groupId })
		.from(dmInvitations)
		.where(and(eq(dmInvitations.recipientDid, did), eq(dmInvitations.status, 'pending')))
		.all();
	const pendingGroupIds = new Set(pendingInvites.map(i => i.groupId));

	const allMessages = await db.select()
		.from(encryptedMessages)
		.where(
			and(
				eq(encryptedMessages.recipientDid, did),
				gte(encryptedMessages.createdAt, since)
			)
		)
		.all();

	// Filter out messages for groups with pending DM invitations
	const messages = pendingGroupIds.size > 0
		? allMessages.filter(m => !pendingGroupIds.has(m.groupId))
		: allMessages;

	const sealed = await db.select()
		.from(sealedMessages)
		.where(
			and(
				eq(sealedMessages.recipientDid, did),
				gte(sealedMessages.createdAt, since)
			)
		)
		.all();

	return c.json({ messages, sealed });
});

/**
 * POST /messages/delivery-token
 * Register (or update) a delivery token hash for a DID.
 * The server stores only the hash — never the actual token.
 */
messageRoutes.post('/delivery-token', async (c) => {
	const { did, tokenHash } = await c.req.json<{ did: string; tokenHash: string }>();

	if (!did || !tokenHash) {
		return c.json({ error: 'did and tokenHash required' }, 400);
	}

	// Upsert — preserve old hash so conversation partners with stale tokens still work
	const existing = await db.select().from(deliveryTokens).where(eq(deliveryTokens.did, did)).get();
	if (existing) {
		if (existing.tokenHash !== tokenHash) {
			// Token changed — save old hash as previous for graceful rotation
			await db.update(deliveryTokens).set({
				tokenHash,
				previousTokenHash: existing.tokenHash,
			}).where(eq(deliveryTokens.did, did));
		}
		// Same token — no update needed
	} else {
		await db.insert(deliveryTokens).values({ did, tokenHash });
	}

	return c.json({ ok: true });
});

/**
 * POST /messages/sealed
 * Store a sealed message. Server cannot see senderDid — only recipientDid + opaque blob.
 * Validates delivery token hash before accepting.
 */
messageRoutes.post('/sealed', async (c) => {
	const body = await c.req.json<{
		recipientDid: string;
		deliveryToken: string; // plaintext token — server hashes it to verify
		sealedPayload: string; // base64
		ephemeralPublicKey: string; // base64
		nonce: string; // base64
	}>();

	if (!body.recipientDid || !body.deliveryToken || !body.sealedPayload || !body.ephemeralPublicKey || !body.nonce) {
		return c.json({ error: 'missing required fields' }, 400);
	}

	// Hash the provided token and check it matches a registered one (current or previous)
	const tokenHash = sha256Hex(body.deliveryToken);
	const token = await db.select().from(deliveryTokens).where(
		or(eq(deliveryTokens.tokenHash, tokenHash), eq(deliveryTokens.previousTokenHash, tokenHash))
	).get();
	if (!token) {
		return c.json({ error: 'invalid delivery token' }, 403);
	}

	const id = nanoid();
	await db.insert(sealedMessages).values({
		id,
		recipientDid: body.recipientDid,
		deliveryTokenHash: tokenHash,
		sealedPayload: body.sealedPayload,
		ephemeralPublicKey: body.ephemeralPublicKey,
		nonce: body.nonce,
	});

	return c.json({ ok: true, id });
});

/**
 * POST /messages/group-delivery-token
 * Register a delivery token hash for a group.
 * By default INSERT-OR-IGNORE: first registration wins (prevents race conditions
 * where multiple members independently generate different tokens).
 * Pass force:true to overwrite (used during key rotation after member kick/leave).
 */
messageRoutes.post('/group-delivery-token', async (c) => {
	const { groupId, tokenHash, force } = await c.req.json<{ groupId: string; tokenHash: string; force?: boolean }>();

	if (!groupId || !tokenHash) {
		return c.json({ error: 'groupId and tokenHash required' }, 400);
	}

	const existing = await db.select().from(groupDeliveryTokens).where(eq(groupDeliveryTokens.groupId, groupId)).get();
	if (existing) {
		if (force) {
			// Rotation: explicitly overwrite the token
			await db.update(groupDeliveryTokens).set({ tokenHash }).where(eq(groupDeliveryTokens.groupId, groupId));
			return c.json({ ok: true });
		}
		// Token already registered — don't overwrite (first-writer-wins)
		return c.json({ ok: true, exists: true });
	} else {
		await db.insert(groupDeliveryTokens).values({ groupId, tokenHash });
		return c.json({ ok: true });
	}
});

/**
 * POST /messages/sealed-group
 * Store a sealed group message. Server cannot see senderDid.
 * Validates group delivery token, then fans out to all group members.
 * The ciphertext is group-key encrypted — same blob for all recipients.
 */
messageRoutes.post('/sealed-group', async (c) => {
	const body = await c.req.json<{
		groupId: string;
		deliveryToken: string; // plaintext — server hashes to verify
		ciphertext: string; // base64 — group-key encrypted (contains senderDid inside)
		nonce: string; // base64
		epoch: number;
	}>();

	if (!body.groupId || !body.deliveryToken || !body.ciphertext || !body.nonce) {
		return c.json({ error: 'missing required fields' }, 400);
	}

	// Validate group delivery token
	const tokenHash = sha256Hex(body.deliveryToken);
	const token = await db.select().from(groupDeliveryTokens).where(eq(groupDeliveryTokens.tokenHash, tokenHash)).get();
	if (!token) {
		return c.json({ error: 'invalid group delivery token' }, 403);
	}

	// Get all group members to fan out
	const members = await db.select().from(groupMembers).where(eq(groupMembers.groupId, body.groupId)).all();

	// Store one message per member (senderDid is 'sealed' — server doesn't know who sent it)
	const ids: string[] = [];
	for (const member of members) {
		const id = nanoid();
		await db.insert(encryptedMessages).values({
			id,
			groupId: body.groupId,
			senderDid: 'sealed',
			recipientDid: member.did,
			epoch: body.epoch,
			ciphertext: body.ciphertext,
			nonce: body.nonce,
		});
		ids.push(id);
	}

	return c.json({ ok: true, ids });
});

/**
 * GET /messages/peers?did=...
 * Returns DIDs that this user has exchanged DMs with (for backup restore).
 * Only returns unique peer DIDs and their groupIds, no message content.
 */
messageRoutes.get('/peers', async (c) => {
	const did = c.req.query('did');
	if (!did) return c.json({ error: 'Missing did' }, 400);

	// Find all unique groupIds where this DID sent or received messages
	// that look like DM groupIds (start with "dm_")
	const sent = await db.selectDistinct({ groupId: encryptedMessages.groupId, peerDid: encryptedMessages.recipientDid })
		.from(encryptedMessages)
		.where(eq(encryptedMessages.senderDid, did))
		.all();

	const received = await db.selectDistinct({ groupId: encryptedMessages.groupId, peerDid: encryptedMessages.senderDid })
		.from(encryptedMessages)
		.where(eq(encryptedMessages.recipientDid, did))
		.all();

	// Also check accepted DM invitations (both directions)
	const sentInvites = await db.select({ groupId: dmInvitations.groupId, peerDid: dmInvitations.recipientDid })
		.from(dmInvitations)
		.where(eq(dmInvitations.senderDid, did))
		.all();

	const receivedInvites = await db.select({ groupId: dmInvitations.groupId, peerDid: dmInvitations.senderDid })
		.from(dmInvitations)
		.where(eq(dmInvitations.recipientDid, did))
		.all();

	// Merge and deduplicate by peerDid
	const peersMap = new Map<string, string>(); // peerDid → groupId
	for (const row of [...sent, ...received, ...sentInvites, ...receivedInvites]) {
		if (row.peerDid !== did && !peersMap.has(row.peerDid)) {
			peersMap.set(row.peerDid, row.groupId);
		}
	}

	const peers = Array.from(peersMap.entries()).map(([peerDid, groupId]) => ({ peerDid, groupId }));
	return c.json(peers);
});
