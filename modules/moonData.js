import fetch from 'node-fetch';
import SunCalc from 'suncalc';
import cache from './cache.js';
import { convertDmsToDecimal } from './coordinates.js';
import { computeMoonData, getMoonTimes, getPhaseName, formatTime } from './moonCompute.js';

// Rise/set/transit, phase name and illumination are computed locally with suncalc.
// (They used to come from aa.usno.navy.mil, which now resets every connection.)
// NASA Dial-a-Moon (via the Cloudflare Worker proxy) is optional enrichment:
// if it's slow or down, the computed values are returned instead.

const NASA_SVS_PROXY = 'https://nasa-svs-proxy.fcc-lol.workers.dev';
const NASA_TIMEOUT_MS = 6000;
const MOON_CACHE_MS = 15 * 60 * 1000;

// Default to NYC coordinates
const DEFAULT_COORDS = convertDmsToDecimal(`40°41'34.4"N 73°58'54.2"W`);

const PRINCIPAL_PHASES = [
  { at: 0.25, name: 'First Quarter' },
  { at: 0.5, name: 'Full Moon' },
  { at: 0.75, name: 'Last Quarter' },
  { at: 1, name: 'New Moon' },
];

function nycIsoMinute(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`;
}

// Next principal phase, e.g. "Full Moon on Dec 23 at 8:28 PM"
function getNextPrincipalPhase(date) {
  const cycleAt = (t) => SunCalc.getMoonIllumination(new Date(t)).phase;
  const start = date.getTime();
  const startCycle = cycleAt(start);
  const next = PRINCIPAL_PHASES.find((p) => p.at > startCycle + 1e-6);

  // Unwrapped phase progress since `start` (handles the 1 -> 0 wrap at new moon)
  const progress = (t) => {
    let c = cycleAt(t);
    if (c < startCycle - 0.5) c += 1;
    return c;
  };

  let lo = start;
  let hi = start;
  const HOUR = 3600 * 1000;
  while (progress(hi) < next.at && hi - start < 31 * 24 * HOUR) hi += 6 * HOUR;
  while (hi - lo > 60 * 1000) {
    const mid = (lo + hi) / 2;
    if (progress(mid) < next.at) lo = mid;
    else hi = mid;
  }

  const when = new Date(hi);
  const day = when.toLocaleDateString('en-US', {
    timeZone: 'America/New_York',
    month: 'short',
    day: 'numeric',
  });
  return `${next.name} on ${day} at ${formatTime(when)}`;
}

async function fetchNASAMoonData(isoTime) {
  const response = await fetch(`${NASA_SVS_PROXY}/${isoTime}`, {
    signal: AbortSignal.timeout(NASA_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`NASA SVS proxy returned ${response.status} ${response.statusText}`);
  }
  return await response.json();
}

const toHttps = (image) =>
  image?.url ? { ...image, url: image.url.replace(/^http:/, 'https:') } : image ?? null;

async function getMoonData(latitude, longitude) {
  const now = new Date();
  const isoTime = nycIsoMinute(now);
  const computed = computeMoonData(now, latitude, longitude);

  let nasa = null;
  try {
    // Dial-a-Moon interprets the timestamp as UTC
    nasa = await fetchNASAMoonData(now.toISOString().slice(0, 16));
  } catch (error) {
    console.warn('NASA moon data unavailable, using computed values:', error.message);
  }

  return {
    phase: {
      ...computed.phase,
      percent: nasa?.phase ?? computed.phase.percent,
      age: nasa?.age ?? computed.phase.age,
    },
    times: computed.times,
    position: {
      ...computed.position,
      distance: nasa?.distance ?? computed.position.distance,
      diameter: nasa?.diameter ?? computed.position.diameter,
      posangle: nasa?.posangle ?? computed.position.posangle,
      j2000_ra: nasa?.j2000_ra ?? null,
      j2000_dec: nasa?.j2000_dec ?? null,
      subsolar_lon: nasa?.subsolar_lon ?? null,
      subsolar_lat: nasa?.subsolar_lat ?? null,
      subearth_lon: nasa?.subearth_lon ?? null,
      subearth_lat: nasa?.subearth_lat ?? null,
    },
    images: {
      standard: toHttps(nasa?.image),
      highres: toHttps(nasa?.image_highres),
      south_up: toHttps(nasa?.su_image),
      south_up_highres: toHttps(nasa?.su_image_highres),
    },
    obscuration: nasa?.obscuration ?? computed.obscuration,
    obscurationUnit: '%',
    nextPhase: getNextPrincipalPhase(now),
    source: nasa ? 'nasa+computed' : 'computed',
    location: { latitude, longitude },
    timestamp: now.toISOString(),
    time: isoTime,
  };
}

const resolveCoords = (lat, lon) => ({
  latitude: lat !== null && !Number.isNaN(lat) ? lat : DEFAULT_COORDS.latitude,
  longitude: lon !== null && !Number.isNaN(lon) ? lon : DEFAULT_COORDS.longitude,
});

/**
 * Get cached moon data. Served instantly from cache (stale-while-revalidate);
 * refreshed in the background every 15 minutes.
 */
export async function getMoonDataCached(lat = null, lon = null) {
  const { latitude, longitude } = resolveCoords(lat, lon);
  const key = `moon_${latitude.toFixed(4)}_${longitude.toFixed(4)}`;
  return cache.getOrFetch(key, MOON_CACHE_MS, () => getMoonData(latitude, longitude));
}

/**
 * Get just NASA Dial-a-Moon data
 */
export async function getNASAMoonDataCached() {
  return cache.getOrFetch('nasa_moon', MOON_CACHE_MS, () =>
    fetchNASAMoonData(new Date().toISOString().slice(0, 16)),
  );
}

/**
 * Rise/set/transit, phase and illumination for today (formerly from USNO; now computed)
 */
export async function getUSNOMoonDataCached(lat = null, lon = null) {
  const { latitude, longitude } = resolveCoords(lat, lon);
  const now = new Date();
  const times = getMoonTimes(now, latitude, longitude);
  const illum = SunCalc.getMoonIllumination(now);
  return {
    rise: formatTime(times.rise),
    upperTransit: formatTime(times.upperTransit),
    set: formatTime(times.set),
    phase: getPhaseName(illum.phase),
    illumination: Math.round(illum.fraction * 100),
    primaryPhase: getNextPrincipalPhase(now),
  };
}
