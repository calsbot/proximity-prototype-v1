/**
 * Seed 500 test profiles spread across European cities.
 * Run with: bun run seed-profiles.ts
 * Targets local server at http://localhost:3000
 */
import nacl from 'tweetnacl';

const BASE = 'http://localhost:3000';

// --- Helpers (from test-e2e.ts) ---

function encodeBase64(arr: Uint8Array): string {
	let binary = '';
	for (let i = 0; i < arr.length; i++) binary += String.fromCharCode(arr[i]);
	return btoa(binary);
}

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function base58btcEncode(bytes: Uint8Array): string {
	const digits = [0];
	for (const byte of bytes) {
		let carry = byte;
		for (let j = 0; j < digits.length; j++) {
			carry += digits[j] << 8;
			digits[j] = carry % 58;
			carry = (carry / 58) | 0;
		}
		while (carry > 0) {
			digits.push(carry % 58);
			carry = (carry / 58) | 0;
		}
	}
	let str = '';
	for (let i = 0; i < bytes.length && bytes[i] === 0; i++) str += '1';
	for (let i = digits.length - 1; i >= 0; i--) str += BASE58_ALPHABET[digits[i]];
	return str;
}

function publicKeyToDid(publicKey: Uint8Array): string {
	const multicodec = new Uint8Array([0xed, 0x01, ...publicKey]);
	return `did:key:z${base58btcEncode(multicodec)}`;
}

// --- Geohash (from frontend/src/lib/geo/geohash.ts) ---

const GEO32 = '0123456789bcdefghjkmnpqrstuvwxyz';

function geohashEncode(lat: number, lon: number, precision: number = 7): string {
	let latRange = { min: -90, max: 90 };
	let lonRange = { min: -180, max: 180 };
	let hash = '';
	let isLon = true;
	let bit = 0;
	let ch = 0;
	while (hash.length < precision) {
		if (isLon) {
			const mid = (lonRange.min + lonRange.max) / 2;
			if (lon >= mid) { ch |= 1 << (4 - bit); lonRange.min = mid; } else { lonRange.max = mid; }
		} else {
			const mid = (latRange.min + latRange.max) / 2;
			if (lat >= mid) { ch |= 1 << (4 - bit); latRange.min = mid; } else { latRange.max = mid; }
		}
		isLon = !isLon;
		bit++;
		if (bit === 5) { hash += GEO32[ch]; bit = 0; ch = 0; }
	}
	return hash;
}

function geohashDecode(hash: string) {
	let latRange = { min: -90, max: 90 };
	let lonRange = { min: -180, max: 180 };
	let isLon = true;
	for (const c of hash) {
		const idx = GEO32.indexOf(c);
		for (let bit = 4; bit >= 0; bit--) {
			if (isLon) {
				const mid = (lonRange.min + lonRange.max) / 2;
				if (idx & (1 << bit)) lonRange.min = mid; else lonRange.max = mid;
			} else {
				const mid = (latRange.min + latRange.max) / 2;
				if (idx & (1 << bit)) latRange.min = mid; else latRange.max = mid;
			}
			isLon = !isLon;
		}
	}
	return { lat: latRange, lon: lonRange };
}

function geohashCenter(hash: string) {
	const b = geohashDecode(hash);
	return { lat: (b.lat.min + b.lat.max) / 2, lon: (b.lon.min + b.lon.max) / 2 };
}

function geohashNeighbors(hash: string): string[] {
	const { lat, lon } = geohashCenter(hash);
	const b = geohashDecode(hash);
	const dLat = b.lat.max - b.lat.min;
	const dLon = b.lon.max - b.lon.min;
	const p = hash.length;
	return [
		[dLat, 0], [dLat, dLon], [0, dLon], [-dLat, dLon],
		[-dLat, 0], [-dLat, -dLon], [0, -dLon], [dLat, -dLon]
	].map(([dy, dx]) => geohashEncode(lat + dy, lon + dx, p));
}

// --- European cities ---

const CITIES: [string, number, number][] = [
	['Berlin', 52.52, 13.405],
	['Paris', 48.8566, 2.3522],
	['London', 51.5074, -0.1278],
	['Amsterdam', 52.3676, 4.9041],
	['Barcelona', 41.3874, 2.1686],
	['Rome', 41.9028, 12.4964],
	['Vienna', 48.2082, 16.3738],
	['Prague', 50.0755, 14.4378],
	['Lisbon', 38.7223, -9.1393],
	['Copenhagen', 55.6761, 12.5683],
	['Stockholm', 59.3293, 18.0686],
	['Munich', 48.1351, 11.582],
	['Hamburg', 53.5511, 9.9937],
	['Zurich', 47.3769, 8.5417],
	['Brussels', 50.8503, 4.3517],
	['Dublin', 53.3498, -6.2603],
	['Warsaw', 52.2297, 21.0122],
	['Budapest', 47.4979, 19.0402],
	['Athens', 37.9838, 23.7275],
	['Madrid', 40.4168, -3.7038],
];

// Random display names
const ADJECTIVES = ['cute', 'hot', 'sweet', 'wild', 'chill', 'fun', 'cool', 'shy', 'bold', 'nice', 'buff', 'slim', 'tall', 'fit', 'zen'];
const NOUNS = ['boy', 'guy', 'dude', 'man', 'bear', 'wolf', 'fox', 'pup', 'bro', 'king', 'ace', 'jet', 'rex', 'max', 'leo'];

function randomName(i: number): string {
	const adj = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)];
	const noun = NOUNS[Math.floor(Math.random() * NOUNS.length)];
	return `${adj}${noun}${i}`;
}

// --- Main ---

async function api(path: string, opts: RequestInit = {}) {
	const res = await fetch(`${BASE}${path}`, {
		headers: { 'Content-Type': 'application/json' },
		...opts
	});
	return { status: res.status, data: await res.json().catch(() => null) };
}

async function seed() {
	const total = 500;
	const perCity = Math.ceil(total / CITIES.length);
	let created = 0;
	let failed = 0;

	console.log(`Seeding ${total} profiles across ${CITIES.length} cities...`);

	for (const [city, baseLat, baseLon] of CITIES) {
		for (let i = 0; i < perCity && created + failed < total; i++) {
			// Random jitter: ~2km radius
			const lat = baseLat + (Math.random() - 0.5) * 0.04;
			const lon = baseLon + (Math.random() - 0.5) * 0.06;

			// Generate keypairs
			const signKp = nacl.sign.keyPair();
			const boxKp = nacl.box.keyPair();
			const did = publicKeyToDid(signKp.publicKey);
			const name = randomName(created);

			// Register
			const reg = await api('/auth/register', {
				method: 'POST',
				body: JSON.stringify({
					did,
					displayName: name,
					publicKey: encodeBase64(signKp.publicKey),
					boxPublicKey: encodeBase64(boxKp.publicKey),
				})
			});

			if (reg.status !== 200) {
				failed++;
				continue;
			}

			// Compute geohash cells
			const hash = geohashEncode(lat, lon, 7);
			const cells = [hash, ...geohashNeighbors(hash)];

			// Update profile with geohash + bio
			await api(`/profiles/${encodeURIComponent(did)}`, {
				method: 'PUT',
				body: JSON.stringify({
					geohashCells: cells,
					bio: `test profile in ${city}`,
					age: 20 + Math.floor(Math.random() * 20),
					tags: JSON.stringify([city.toLowerCase()]),
				})
			});

			created++;
			if (created % 50 === 0) console.log(`  ${created}/${total} created...`);
		}
	}

	console.log(`Done: ${created} created, ${failed} failed`);
}

seed().catch(console.error);
