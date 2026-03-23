import { writable, derived } from 'svelte/store';
import { encode, generateDecoyCells } from '$lib/geo/geohash';

interface LocationState {
	lat: number | null;
	lon: number | null;
	geohash: string | null;
	queryCells: string[]; // real + decoys, shuffled
	permission: 'prompt' | 'granted' | 'denied';
	error: 'none' | 'unavailable' | 'timeout'; // environment errors (not permission)
	approximate: boolean; // true = IP-based, false = GPS/wifi
	precision: number;
}

export const locationStore = writable<LocationState>({
	lat: null,
	lon: null,
	geohash: null,
	queryCells: [],
	permission: 'prompt',
	error: 'none',
	approximate: false,
	precision: 6 // ~1.2km cells
});

export const hasLocation = derived(locationStore, ($s) => $s.geohash !== null);

let watchId: number | null = null;

/**
 * Request geolocation and compute geohash + decoy cells.
 * MUST be called from a user gesture (click/tap) for Firefox compatibility.
 * Strategy:
 *  1. Quick high-accuracy attempt (3s) — works if GPS is warm
 *  2. Fall back to low-accuracy (cell/wifi, cached OK) — fast on most devices
 *  3. Start watchPosition as a background listener for when GPS warms up
 *  4. If all fails, fall back to IP-based location from Cloudflare headers
 */
export async function requestLocation(precision: number = 6): Promise<void> {
	if (!navigator.geolocation) {
		await tryIpFallback(precision);
		return;
	}

	// Pre-check permission state (avoids silent block in Chrome)
	if (navigator.permissions) {
		try {
			const status = await navigator.permissions.query({ name: 'geolocation' });
			console.log('[location] Permissions API state:', status.state);
			if (status.state === 'denied') {
				locationStore.update((s) => ({ ...s, permission: 'denied' }));
				await tryIpFallback(precision);
				return;
			}
		} catch (e) {
			console.log('[location] Permissions API not supported:', e);
		}
	}

	// Clear previous error
	locationStore.update((s) => ({ ...s, error: 'none' }));

	const setLocation = (pos: GeolocationPosition) => {
		const { latitude, longitude } = pos.coords;
		const hash = encode(latitude, longitude, precision);
		const cells = generateDecoyCells(hash, 11);
		locationStore.set({
			lat: latitude, lon: longitude, geohash: hash,
			queryCells: cells, permission: 'granted', error: 'none',
			approximate: false, precision
		});
	};

	return new Promise((resolve) => {
		let resolved = false;
		const done = () => { if (!resolved) { resolved = true; resolve(); } };

		// Safety timeout — if nothing fires at all
		const safetyTimer = setTimeout(async () => {
			locationStore.update((s) => ({ ...s, permission: 'granted', error: 'timeout' }));
			startWatch(precision, setLocation);
			await tryIpFallback(precision);
			done();
		}, 20000);

		// Cross-check: is permission REALLY denied, or is the browser lying?
		// Firefox returns PERMISSION_DENIED (code 1) even when OS says "allowed while using"
		const isReallyDenied = async (): Promise<boolean> => {
			if (!navigator.permissions) return true;
			try {
				const status = await navigator.permissions.query({ name: 'geolocation' });
				return status.state === 'denied';
			} catch { return true; }
		};

		const handlePermError = async () => {
			clearTimeout(safetyTimer);
			const reallyDenied = await isReallyDenied();
			console.log('[location] handlePermError: isReallyDenied=' + reallyDenied);
			if (reallyDenied) {
				locationStore.update((s) => ({ ...s, permission: 'denied' }));
				await tryIpFallback(precision);
			} else {
				// Browser said denied but permissions API says granted/prompt — environment issue
				locationStore.update((s) => ({ ...s, permission: 'granted', error: 'unavailable' }));
				startWatch(precision, setLocation);
				await tryIpFallback(precision);
			}
			done();
		};

		// Attempt 1: quick high-accuracy (GPS warm? great)
		console.log('[location] Attempt 1: high-accuracy (3s timeout)');
		navigator.geolocation.getCurrentPosition(
			(pos) => {
				console.log('[location] Attempt 1 OK:', pos.coords.latitude, pos.coords.longitude);
				clearTimeout(safetyTimer);
				setLocation(pos);
				startWatch(precision, setLocation);
				done();
			},
			(err) => {
				console.log('[location] Attempt 1 failed: code=' + err.code, err.message);
				if (err.code === 1) {
					handlePermError();
					return;
				}
				// GPS not ready — try low accuracy (cell/wifi), accept cached up to 10 min
				console.log('[location] Attempt 2: low-accuracy (12s timeout, 10min cache)');
				navigator.geolocation.getCurrentPosition(
					(pos) => {
						console.log('[location] Attempt 2 OK:', pos.coords.latitude, pos.coords.longitude);
						clearTimeout(safetyTimer);
						setLocation(pos);
						startWatch(precision, setLocation);
						done();
					},
					async (err2) => {
						console.log('[location] Attempt 2 failed: code=' + err2.code, err2.message);
						clearTimeout(safetyTimer);
						if (err2.code === 1) {
							await handlePermError();
						} else {
							locationStore.update((s) => ({
								...s,
								permission: 'granted',
								error: err2.code === 2 ? 'unavailable' : 'timeout'
							}));
							startWatch(precision, setLocation);
							await tryIpFallback(precision);
						}
						done();
					},
					{ enableHighAccuracy: false, timeout: 12000, maximumAge: 600000 }
				);
			},
			{ enableHighAccuracy: true, timeout: 3000 }
		);
	});
}

/**
 * Silent location refresh — only works if permission is already 'granted'.
 * Safe to call on mount (no popup). Falls back to IP if geolocation fails.
 */
export async function refreshLocationIfGranted(precision: number = 6): Promise<void> {
	if (!navigator.permissions) return;
	try {
		const status = await navigator.permissions.query({ name: 'geolocation' });
		if (status.state !== 'granted') return;
	} catch { return; }
	await requestLocation(precision);
}

/** IP-based fallback — coarse city-level location from Cloudflare headers */
async function tryIpFallback(precision: number): Promise<void> {
	// Only use IP fallback if we don't already have a real location
	const current = await new Promise<LocationState>((r) => locationStore.subscribe(r)());
	if (current.geohash && !current.approximate) return;

	try {
		const BASE = import.meta.env.VITE_API_URL || '';
		const resp = await fetch(`${BASE}/location/ip`);
		if (!resp.ok) return;
		const { lat, lon } = await resp.json();
		if (typeof lat !== 'number' || typeof lon !== 'number') return;
		// Use coarser precision for IP location (city-level ~5km)
		const ipPrecision = Math.min(precision, 4);
		const hash = encode(lat, lon, ipPrecision);
		const cells = generateDecoyCells(hash, 11);
		locationStore.update((s) => {
			// Don't overwrite real GPS location
			if (s.geohash && !s.approximate) return s;
			return {
				...s,
				lat, lon, geohash: hash,
				queryCells: cells, approximate: true,
				precision: ipPrecision
			};
		});
	} catch {}
}

/** Start a background watcher that updates location as GPS warms up */
function startWatch(precision: number, setLocation: (pos: GeolocationPosition) => void) {
	if (watchId !== null) return;
	watchId = navigator.geolocation.watchPosition(
		(pos) => setLocation(pos),
		() => {}, // ignore watch errors silently
		{ enableHighAccuracy: true, maximumAge: 30000 }
	);
}

/** Stop the background watcher */
export function stopWatch() {
	if (watchId !== null) {
		navigator.geolocation.clearWatch(watchId);
		watchId = null;
	}
}
