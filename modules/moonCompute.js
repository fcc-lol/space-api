import SunCalc from 'suncalc';

// Moon calculations for /moon (the dashboard reads these from the API)
// Local moon calculations (replaces USNO + NASA Dial-a-Moon lookups).
// Everything here runs in a few milliseconds, so the moon dashboard can render
// immediately without waiting on any network request.

const TZ = "America/New_York";
const SYNODIC_MONTH = 29.530588853;
const MOON_RADIUS_KM = 1737.4;
// Altitude of the moon's upper limb at rise/set, as used by suncalc (degrees)
const RISE_SET_ALTITUDE = 0.133;
const MINUTE = 60 * 1000;

const RAD_TO_DEG = 180 / Math.PI;

// Offset (ms) of America/New_York from UTC at a given instant
function tzOffsetMs(date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric"
  }).formatToParts(date);
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  const asUTC = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second")
  );
  return asUTC - Math.floor(date.getTime() / 1000) * 1000;
}

// Midnight (start of the calendar day) in New York for the given instant
export function nycMidnight(date) {
  const local = new Date(date.getTime() + tzOffsetMs(date));
  const guess = Date.UTC(
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate()
  );
  // Correct for the offset at midnight itself (handles DST days)
  return new Date(guess - tzOffsetMs(new Date(guess - tzOffsetMs(date))));
}

export function formatTime(date) {
  if (!date) return null;
  return date.toLocaleTimeString("en-US", {
    timeZone: TZ,
    hour: "numeric",
    minute: "2-digit"
  });
}

// Rise, set and upper transit for the New York calendar day containing `date`
export function getMoonTimes(date, lat, lng) {
  const start = nycMidnight(date).getTime();
  const end = nycMidnight(new Date(start + 36 * 60 * MINUTE)).getTime(); // next midnight
  const altitudes = [];
  for (let t = start; t <= end; t += MINUTE) {
    altitudes.push(SunCalc.getMoonPosition(new Date(t), lat, lng).altitude * RAD_TO_DEG);
  }

  let rise = null;
  let set = null;
  let transit = null;
  for (let i = 1; i < altitudes.length; i++) {
    const prev = altitudes[i - 1] - RISE_SET_ALTITUDE;
    const cur = altitudes[i] - RISE_SET_ALTITUDE;
    // Interpolate the crossing to sub-minute precision
    const crossing = () =>
      new Date(start + (i - 1 + prev / (prev - cur)) * MINUTE);
    if (!rise && prev < 0 && cur >= 0) rise = crossing();
    if (!set && prev >= 0 && cur < 0) set = crossing();
    if (
      !transit &&
      i < altitudes.length - 1 &&
      altitudes[i] >= altitudes[i - 1] &&
      altitudes[i] > altitudes[i + 1]
    ) {
      transit = new Date(start + i * MINUTE);
    }
  }

  return { rise, set, upperTransit: transit };
}

export function getPhaseName(phase) {
  // `phase` is 0..1 (0 = new, 0.25 = first quarter, 0.5 = full, 0.75 = last quarter).
  // Principal phases are shown within ~half a day of the exact moment.
  const window = 0.5 / SYNODIC_MONTH;
  const near = (target) =>
    Math.abs(phase - target) < window || Math.abs(phase - target - 1) < window;
  if (near(0)) return "New Moon";
  if (near(0.25)) return "First Quarter";
  if (near(0.5)) return "Full Moon";
  if (near(0.75)) return "Last Quarter";
  if (phase < 0.25) return "Waxing Crescent";
  if (phase < 0.5) return "Waxing Gibbous";
  if (phase < 0.75) return "Waning Gibbous";
  return "Waning Crescent";
}

// Days since the previous new moon. (illum.phase * mean month is off by up to
// ~0.5 day because the moon's orbital speed varies, so find the actual new moon.)
export function getMoonAge(date) {
  const cycleAt = (t) => SunCalc.getMoonIllumination(new Date(t)).phase;
  const HOUR = 3600 * 1000;
  const now = date.getTime();
  // Step back until the phase wraps from ~1 to ~0 (new moon), then bisect
  let hi = now;
  let lo = now - 6 * HOUR;
  while (cycleAt(lo) < cycleAt(hi) + 0.5 && now - lo < 32 * 24 * HOUR) {
    hi = lo;
    lo -= 6 * HOUR;
  }
  while (hi - lo > 60 * 1000) {
    const mid = (lo + hi) / 2;
    if (cycleAt(mid) > 0.5) lo = mid;
    else hi = mid;
  }
  return (now - hi) / (24 * HOUR);
}

// Same shape as the space-api /moon response
export function computeMoonData(date, lat, lng) {
  const illum = SunCalc.getMoonIllumination(date);
  const pos = SunCalc.getMoonPosition(date, lat, lng);
  const times = getMoonTimes(date, lat, lng);

  const diameter =
    2 * Math.atan(MOON_RADIUS_KM / pos.distance) * RAD_TO_DEG * 3600;
  // Position angle of the bright limb's midpoint, measured eastward from north
  const brightLimbAngle = (illum.angle * RAD_TO_DEG + 360) % 360;

  return {
    phase: {
      percent: illum.fraction * 100,
      name: getPhaseName(illum.phase),
      illumination: illum.fraction * 100,
      illuminationUnit: "%",
      age: getMoonAge(date),
      ageUnit: "days",
      fraction: illum.fraction,
      cycle: illum.phase,
      brightLimbAngle
    },
    times: {
      rise: formatTime(times.rise),
      set: formatTime(times.set),
      upperTransit: formatTime(times.upperTransit)
    },
    position: {
      distance: pos.distance,
      distanceUnit: "km",
      diameter,
      diameterUnit: "arcseconds",
      posangle: brightLimbAngle,
      angleUnit: "degrees",
      altitude: pos.altitude * RAD_TO_DEG,
      azimuth: pos.azimuth * RAD_TO_DEG
    },
    // Eclipse obscuration; 0 outside of lunar eclipses (overridden by NASA data when available)
    obscuration: 0,
    obscurationUnit: "%",
    location: { latitude: lat, longitude: lng },
    timestamp: date.toISOString()
  };
}
