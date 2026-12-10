'use strict';

// When a photo was taken, from its EXIF. sharp (already a dependency) hands
// back the raw EXIF block; this reads the one date out of it, in either
// byte order. Nothing else in EXIF is parsed.
//
// Order: DateTimeOriginal, then DateTimeDigitized (both in the Exif IFD),
// then IFD0's DateTime. Each uses its OffsetTime* tag when there is one;
// without it the camera's local time is read as UTC.

const MAX_ENTRIES = 512;

const TAGS = {
  EXIF_IFD: 0x8769,
  DATE_TIME: 0x0132,
  DATE_TIME_ORIGINAL: 0x9003,
  DATE_TIME_DIGITIZED: 0x9004,
  OFFSET_TIME: 0x9010,
  OFFSET_TIME_ORIGINAL: 0x9011,
  OFFSET_TIME_DIGITIZED: 0x9012,
};

function parseExifDate(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return null;
  try {
    const t = buf.toString('latin1', 0, 6) === 'Exif\0\0' ? 6 : 0;
    const order = buf.toString('latin1', t, t + 2);
    if (order !== 'II' && order !== 'MM') return null;
    const le = order === 'II';
    const u16 = p => (le ? buf.readUInt16LE(p) : buf.readUInt16BE(p));
    const u32 = p => (le ? buf.readUInt32LE(p) : buf.readUInt32BE(p));
    if (u16(t + 2) !== 42) return null;

    const readIfd = offset => {
      const tags = new Map();
      const at = t + offset;
      if (!offset || at + 2 > buf.length) return tags;
      const n = Math.min(u16(at), MAX_ENTRIES);
      for (let i = 0; i < n; i++) {
        const e = at + 2 + i * 12;
        if (e + 12 > buf.length) break;
        tags.set(u16(e), { type: u16(e + 2), count: u32(e + 4), pos: e + 8 });
      }
      return tags;
    };
    const ascii = entry => {
      if (!entry || entry.type !== 2 || !entry.count) return null;
      const start = entry.count <= 4 ? entry.pos : t + u32(entry.pos);
      const end = start + entry.count;
      if (end > buf.length) return null;
      return buf.toString('latin1', start, end).replace(/\0.*$/s, '').trim() || null;
    };

    const ifd0 = readIfd(u32(t + 4));
    const exifPtr = ifd0.get(TAGS.EXIF_IFD);
    const exif = exifPtr ? readIfd(u32(exifPtr.pos)) : new Map();
    const candidates = [
      [exif.get(TAGS.DATE_TIME_ORIGINAL), exif.get(TAGS.OFFSET_TIME_ORIGINAL)],
      [exif.get(TAGS.DATE_TIME_DIGITIZED), exif.get(TAGS.OFFSET_TIME_DIGITIZED)],
      [ifd0.get(TAGS.DATE_TIME), exif.get(TAGS.OFFSET_TIME)],
    ];
    for (const [dateEntry, offsetEntry] of candidates) {
      const iso = toIso(ascii(dateEntry), ascii(offsetEntry));
      if (iso) return iso;
    }
  } catch { /* a malformed block has no date */ }
  return null;
}

// "2023:05:01 10:00:00" (+ "+02:00") → ISO, or null for anything else,
// including the all-zero date cameras write when their clock was never set.
function toIso(value, offset) {
  const m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(value || '');
  if (!m || m[1] === '0000') return null;
  const tz = /^[+-]\d{2}:\d{2}$/.test(offset || '') ? offset : 'Z';
  const ms = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${tz}`);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

// Reads only the file's header. A file sharp can't open (a HEIC without
// libheif, a truncated JPEG) has no capture date.
async function captureDate(file) {
  try {
    const { exif } = await require('sharp')(file).metadata();
    return exif ? parseExifDate(exif) : null;
  } catch {
    return null;
  }
}

module.exports = { captureDate, parseExifDate };
