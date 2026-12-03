/**
 * Generates the tiny media test fixtures in this folder, byte by byte, so their
 * origin is clear (no camera photos, no third-party images):
 *
 * - `photo.jpg`: a valid 1x1 grayscale baseline JPEG with no EXIF.
 * - `gps.jpg`: the same JPEG with an APP1 EXIF segment whose GPS IFD holds a
 *   latitude and longitude (a point in New York), as a phone camera writes it.
 * - `photo.png`: a valid 1x1 RGB PNG.
 * - `not-image.txt`: plain text.
 *
 * Run from `apps/api`: `pnpm exec tsx test/fixtures/media/make-fixtures.ts`.
 * The output is deterministic; the generated files are committed.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

const OUT = __dirname;

function u16be(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
}

/** A JPEG marker segment: FF, marker, 2-byte length (payload + 2), payload. */
function segment(marker: number, payload: Buffer): Buffer {
  return Buffer.concat([Buffer.from([0xff, marker]), u16be(payload.length + 2), payload]);
}

/** 1x1 grayscale baseline JPEG: one 8x8 block whose coefficients are all zero (mid gray). */
function jpeg(extraSegments: Buffer[] = []): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);
  const app0 = segment(0xe0, Buffer.from([0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00])); // "JFIF\0", v1.1, no density, no thumbnail
  const dqt = segment(0xdb, Buffer.concat([Buffer.from([0x00]), Buffer.alloc(64, 1)])); // table 0, 8-bit, all ones
  const sof0 = segment(0xc0, Buffer.from([0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00])); // 8-bit, 1x1, one component (id 1, 1x1 sampling, table 0)
  const oneCode = (cls: number) => Buffer.concat([Buffer.from([cls]), Buffer.from([1, ...new Array<number>(15).fill(0)]), Buffer.from([0x00])]);
  const dhtDc = segment(0xc4, oneCode(0x00)); // DC table 0: symbol 0 (diff category 0) = code "0"
  const dhtAc = segment(0xc4, oneCode(0x10)); // AC table 0: symbol 0x00 (EOB) = code "0"
  const sos = segment(0xda, Buffer.from([0x01, 0x01, 0x00, 0x00, 0x3f, 0x00])); // one component, tables 0/0, Ss 0, Se 63
  const scan = Buffer.from([0x3f]); // bits "0" (DC 0) + "0" (EOB), padded with ones
  const eoi = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([soi, app0, ...extraSegments, dqt, sof0, dhtDc, dhtAc, sos, scan, eoi]);
}

/** APP1 "Exif" segment: little-endian TIFF, IFD0 with only a GPSInfo pointer, GPS IFD with lat/lon. */
function exifGpsSegment(): Buffer {
  const tiff = Buffer.alloc(128);
  tiff.write("II", 0, "latin1");
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4); // IFD0 offset
  // IFD0 at 8: one entry, then next-IFD offset 0 (18 bytes).
  tiff.writeUInt16LE(1, 8);
  entry(tiff, 10, 0x8825, 4, 1, 26); // GPSInfo (LONG) -> GPS IFD at 26
  tiff.writeUInt32LE(0, 22);
  // GPS IFD at 26: four entries, then next-IFD offset 0 (54 bytes); values at 80.
  tiff.writeUInt16LE(4, 26);
  entry(tiff, 28, 0x0001, 2, 2, 0x4e); // GPSLatitudeRef "N\0" stored inline
  entry(tiff, 40, 0x0002, 5, 3, 80); // GPSLatitude (3 RATIONAL)
  entry(tiff, 52, 0x0003, 2, 2, 0x57); // GPSLongitudeRef "W"
  entry(tiff, 64, 0x0004, 5, 3, 104); // GPSLongitude (3 RATIONAL)
  tiff.writeUInt32LE(0, 76);
  rationals(tiff, 80, [40, 42, 46]); // 40°42'46" N
  rationals(tiff, 104, [74, 0, 21]); // 74°0'21" W
  return segment(0xe1, Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]));
}

function entry(b: Buffer, at: number, tag: number, type: number, count: number, value: number): void {
  b.writeUInt16LE(tag, at);
  b.writeUInt16LE(type, at + 2);
  b.writeUInt32LE(count, at + 4);
  b.writeUInt32LE(value, at + 8);
}

function rationals(b: Buffer, at: number, values: number[]): void {
  values.forEach((v, i) => {
    b.writeUInt32LE(v, at + i * 8);
    b.writeUInt32LE(1, at + i * 8 + 4);
  });
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (const byte of data) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const typeAndData = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData));
  return Buffer.concat([len, typeAndData, crc]);
}

/** 1x1 RGB PNG (one teal pixel). */
function png(): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr.writeUInt8(8, 8); // bit depth
  ihdr.writeUInt8(2, 9); // color type RGB
  const idat = deflateSync(Buffer.from([0x00, 0x00, 0x80, 0x80])); // filter none + one pixel
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
}

writeFileSync(join(OUT, "photo.jpg"), jpeg());
writeFileSync(join(OUT, "gps.jpg"), jpeg([exifGpsSegment()]));
writeFileSync(join(OUT, "photo.png"), png());
writeFileSync(join(OUT, "not-image.txt"), "This is a plain text file, not an image.\n");
