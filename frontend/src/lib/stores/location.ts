import { writable, derived } from 'svelte/store';
import { encode, generateDecoyCells } from '$lib/geo/geohash';

interface LocationState {
	lat: number | null;
	lon: number | null;
	geohash: string | null;
	queryCells: string[]; // real + decoys, shuffled
	permission: 'prompt' | 'granted' | 'denied';
	error: 'none' | 'unavailable' | 'timeout'; // environment errors (not permission)
	precision: number;
}

export const locationStore = writable<LocationState>({
	lat: null,
	lon: null,
	geohash: null,
	queryCells: [],
	permission: 'prompt',
	error: 'none',
	precision: 6 // ~1.2km cells
});

export const hasLocation = derived(locationStore, ($s) => $s.geohash !== null);

let watchId: number | null = null;

/**
 * Request geolocation and compute geohash + decoy cells.
 * Strategy:
 *  1. Quick high-accuracy attempt (3s) — works if GPS is warm
 *  2. Fall back to low-accuracy (cell/wifi, cached OK) — fast on most devices
 *  3. Start watchPosition as a background listener for when GPS warms up
 * POSITION_UNAVAILABLE and TIMEOUT are treated as environment problems,
 * NOT permission denial — shows OS-level guidance instead.
 */
export async function requestLocation(precision: number = 6): Promise<void> {
	if (!navigator.geolocation) {
		locationStore.update((s) => ({ ...s, permission: 'denied' }));
		return;
	}

	// Pre-check permission state (avoids silent block in Chrome)
	if (navigator.permissions) {
		try {
			const status = await navigator.permissions.query({ name: 'geolocation' });
			if (status.state === 'denied') {
				locationStore.update((s) => ({ ...s, permission: 'denied' }));
				return;
			}
		} catch {
			// permissions.query not supported — continue to getCurrentPosition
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
			queryCells: cells, permission: 'granted', error: 'none', precision
		});
	};

	return new Promise((resolve) => {
		let resolved = false;
		const done = () => { if (!resolved) { resolved = true; resolve(); } };

		// Safety timeout — if nothing fires at all (browser extension interference etc)
		const safetyTimer = setTimeout(() => {
			locationStore.update((s) => ({ ...s, permission: 'granted', error: 'timeout' }));
			startWatch(precision, setLocation);
			done();
		}, 20000);

		// Attempt 1: quick high-accuracy (GPS warm? great)
		navigator.geolocation.getCurrentPosition(
			(pos) => {
				clearTimeout(safetyTimer);
				setLocation(pos);
				startWatch(precision, setLocation);
				done();
			},
			(err) => {
				if (err.code === 1) {
					// PERMISSION_DENIED — real denial
					clearTimeout(safetyTimer);
					locationStore.update((s) => ({ ...s, permission: 'denied' }));
					done();
					return;
				}
				// GPS not ready — try low accuracy (cell/wifi), accept cached up to 10 min
				navigator.geolocation.getCurrentPosition(
					(pos) => {
						clearTimeout(safetyTimer);
						setLocation(pos);
						startWatch(precision, setLocation);
						done();
					},
					(err2) => {
						clearTimeout(safetyTimer);
						if (err2.code === 1) {
							locationStore.update((s) => ({ ...s, permission: 'denied' }));
						} else {
							// Environment problem — permission is fine, OS/GPS is the issue
							locationStore.update((s) => ({
								...s,
								permission: 'granted',
								error: err2.code === 2 ? 'unavailable' : 'timeout'
							}));
							// Start watching — GPS may warm up shortly
							startWatch(precision, setLocation);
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

/** Start a background watcher that updates location as GPS warms up */
function startWatch(precision: number, setLocation: (pos: GeolocationPosition) => void) {
	if (watchId !== null) return;
	watchId = navigator.geolocation.watchPosition(
		(pos) => setLocation(pos),
		() => {}, // ignore watch errors silently
		{ enableHighAccuracy: true, maximumAge: 30000 }
	);
}

/** Stop the background watcher (call on page cleanup if needed) */
export function stopWatch() {
	if (watchId !== null) {
		navigator.geolocation.clearWatch(watchId);
		watchId = null;
	}
}
