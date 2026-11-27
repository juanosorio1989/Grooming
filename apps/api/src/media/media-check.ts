import { parse } from "exifr";
import type { MediaContentType } from "@grooming/contracts";

const HEIC_BRANDS = new Set(["heic", "heix", "mif1"]);

const ascii = (b: Buffer, start: number, end: number) => b.subarray(start, end).toString("latin1");

/**
 * The image type from the file's magic bytes, or null when it is none of the
 * accepted types. JPEG `FF D8 FF`; PNG signature; WebP `RIFF....WEBP`; HEIC an
 * ISO-BMFF `ftyp` box whose major brand is `heic`, `heix` or `mif1`.
 */
export function sniffImageType(head: Buffer): MediaContentType | null {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (head.length >= 12 && ascii(head, 0, 4) === "RIFF" && ascii(head, 8, 12) === "WEBP") return "image/webp";
  if (head.length >= 12 && ascii(head, 4, 8) === "ftyp" && HEIC_BRANDS.has(ascii(head, 8, 12))) return "image/heic";
  return null;
}

// Only the TIFF/IFD0 path to the GPS IFD; nothing else is parsed or revived.
const GPS_ONLY = {
  tiff: true,
  gps: true,
  exif: false,
  interop: false,
  ifd1: false,
  xmp: false,
  icc: false,
  iptc: false,
  jfif: false,
  ihdr: false,
  makerNote: false,
  userComment: false,
  mergeOutput: false,
  translateKeys: false,
  translateValues: false,
  reviveValues: false,
};

// XMP packets can repeat the location as text (`exif:GPSLatitude="..."`).
const XMP_GPS = /GPS(Latitude|Longitude)/;

/**
 * The TIFF payload of a PNG `eXIf` chunk or a WebP `EXIF` chunk, or null.
 * exifr reads JPEG and HEIC itself but not WebP, and WebP puts EXIF after the
 * image data, so both container formats are walked here.
 */
function containerExif(file: Buffer): Buffer | null {
  const type = sniffImageType(file);
  if (type === "image/png") {
    for (let at = 8; at + 12 <= file.length; ) {
      const len = file.readUInt32BE(at);
      if (ascii(file, at + 4, at + 8) === "eXIf") return file.subarray(at + 8, Math.min(file.length, at + 8 + len));
      at += 12 + len;
    }
    return null;
  }
  if (type === "image/webp") {
    for (let at = 12; at + 8 <= file.length; ) {
      const len = file.readUInt32LE(at + 4);
      if (ascii(file, at, at + 4) === "EXIF") {
        const payload = file.subarray(at + 8, Math.min(file.length, at + 8 + len));
        return ascii(payload, 0, 6) === "Exif\0\0" ? payload.subarray(6) : payload;
      }
      at += 8 + len + (len % 2); // chunks are padded to an even size
    }
    return null;
  }
  return null;
}

// `Exif\0` starts the EXIF block in JPEG/WebP (`Exif\0\0`) and is the NUL-ended item type in a HEIC
// `infe` box. The NUL keeps XMP text such as `exif:ExifVersion` from counting as EXIF.
const EXIF_MARKER = Buffer.from("Exif\0", "latin1");

/**
 * True when the file still carries location metadata: any tag in an EXIF GPS
 * IFD (JPEG, HEIC, PNG `eXIf`, WebP `EXIF`), or a GPS latitude/longitude in an
 * XMP packet. Pass the whole file: WebP and HEIC may store metadata after the
 * image data.
 *
 * Fails closed: when the file has EXIF (an `Exif\0` marker, or a PNG/WebP EXIF
 * chunk) that exifr cannot read (it throws, reports parse errors, or finds
 * nothing), the answer is true, so an unreadable block that might hold GPS is
 * rejected. Files with no EXIF at all are false; the type check runs first and
 * rejects files that are not images.
 */
export async function hasGpsTags(file: Buffer): Promise<boolean> {
  if (XMP_GPS.test(file.toString("latin1"))) return true;
  const tiff = containerExif(file);
  const hasExif = tiff !== null || file.includes(EXIF_MARKER);
  let out: { gps?: Record<string, unknown>; errors?: unknown[] } | undefined;
  try {
    out = (await parse(tiff ?? file, GPS_ONLY)) as typeof out;
  } catch {
    return hasExif;
  }
  if (out?.gps !== undefined && Object.keys(out.gps).length > 0) return true;
  const unread = out === undefined || (out.errors !== undefined && out.errors.length > 0);
  return hasExif && unread;
}
