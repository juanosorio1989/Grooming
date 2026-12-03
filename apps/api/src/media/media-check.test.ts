import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hasGpsTags, sniffImageType } from "./media-check.js";

const fixture = (name: string) => readFileSync(join(__dirname, "../../test/fixtures/media", name));

describe("sniffImageType", () => {
  it("detects JPEG and PNG fixtures", () => {
    expect(sniffImageType(fixture("photo.jpg"))).toBe("image/jpeg");
    expect(sniffImageType(fixture("gps.jpg"))).toBe("image/jpeg");
    expect(sniffImageType(fixture("photo.png"))).toBe("image/png");
  });

  it("returns null for text, empty and short buffers", () => {
    expect(sniffImageType(fixture("not-image.txt"))).toBeNull();
    expect(sniffImageType(Buffer.alloc(0))).toBeNull();
    expect(sniffImageType(Buffer.from([0xff, 0xd8]))).toBeNull();
  });

  it("detects HEIC from a 12-byte ftyp header (heic, heix, mif1) and not other brands", () => {
    const ftyp = (brand: string) => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from(`ftyp${brand}`, "latin1")]);
    expect(sniffImageType(ftyp("heic"))).toBe("image/heic");
    expect(sniffImageType(ftyp("heix"))).toBe("image/heic");
    expect(sniffImageType(ftyp("mif1"))).toBe("image/heic");
    expect(sniffImageType(ftyp("isom"))).toBeNull(); // MP4 video
  });

  it("detects WebP (RIFF....WEBP) and not other RIFF files", () => {
    const riff = (form: string) => Buffer.concat([Buffer.from("RIFF", "latin1"), Buffer.from([4, 0, 0, 0]), Buffer.from(form, "latin1")]);
    expect(sniffImageType(riff("WEBP"))).toBe("image/webp");
    expect(sniffImageType(riff("WAVE"))).toBeNull();
  });
});

describe("hasGpsTags", () => {
  it("true for a JPEG with an EXIF GPS IFD", async () => {
    expect(await hasGpsTags(fixture("gps.jpg"))).toBe(true);
  });

  // The TIFF block (GPS IFD) of gps.jpg, re-wrapped in the PNG and WebP containers.
  const gpsTiff = () => {
    const jpg = fixture("gps.jpg");
    const at = jpg.indexOf(Buffer.from("Exif\0\0", "latin1")) + 6;
    return jpg.subarray(at, at + 128);
  };

  it("true for a PNG eXIf chunk with GPS (after IDAT too)", async () => {
    const png = fixture("photo.png");
    const iend = png.length - 12;
    const tiff = gpsTiff();
    const len = Buffer.alloc(4);
    len.writeUInt32BE(tiff.length);
    const exif = Buffer.concat([len, Buffer.from("eXIf", "latin1"), tiff, Buffer.alloc(4)]); // CRC not checked
    expect(await hasGpsTags(Buffer.concat([png.subarray(0, iend), exif, png.subarray(iend)]))).toBe(true);
  });

  it("true for a WebP EXIF chunk with GPS after the image data, with or without the Exif prefix", async () => {
    const chunk = (fourcc: string, data: Buffer) => {
      const len = Buffer.alloc(4);
      len.writeUInt32LE(data.length);
      return Buffer.concat([Buffer.from(fourcc, "latin1"), len, data, Buffer.alloc(data.length % 2)]);
    };
    const webp = (exif: Buffer) => {
      const body = Buffer.concat([Buffer.from("WEBP", "latin1"), chunk("VP8X", Buffer.alloc(10)), chunk("VP8 ", Buffer.alloc(11)), chunk("EXIF", exif)]);
      const size = Buffer.alloc(4);
      size.writeUInt32LE(body.length);
      return Buffer.concat([Buffer.from("RIFF", "latin1"), size, body]);
    };
    expect(sniffImageType(webp(gpsTiff()))).toBe("image/webp");
    expect(await hasGpsTags(webp(gpsTiff()))).toBe(true);
    expect(await hasGpsTags(webp(Buffer.concat([Buffer.from("Exif\0\0", "latin1"), gpsTiff()])))).toBe(true);
    // An EXIF chunk that cannot be read fails closed (see "fail closed" below).
    expect(await hasGpsTags(webp(Buffer.alloc(8)))).toBe(true);
  });

  it("true for a location left in an XMP packet", async () => {
    const xmp = Buffer.concat([fixture("photo.jpg").subarray(0, 2), Buffer.from('<x:xmpmeta><rdf:Description exif:GPSLatitude="40,42.7N"/></x:xmpmeta>', "latin1")]);
    expect(await hasGpsTags(xmp)).toBe(true);
  });

  it("false without EXIF, for PNG, text and random bytes", async () => {
    expect(await hasGpsTags(fixture("photo.jpg"))).toBe(false);
    expect(await hasGpsTags(fixture("photo.png"))).toBe(false);
    expect(await hasGpsTags(fixture("not-image.txt"))).toBe(false);
    const random = Buffer.from(Array.from({ length: 512 }, (_, i) => (i * 73 + 41) % 256));
    expect(await hasGpsTags(random)).toBe(false);
  });

  describe("fail closed: unreadable EXIF counts as GPS", () => {
    const ftyp = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypheic\0\0\0\0mif1heic", "latin1")]);

    it("true for a HEIC whose EXIF block exifr cannot parse", async () => {
      const broken = Buffer.concat([ftyp, Buffer.from("Exif\0\0MM\0\x2a", "latin1"), Buffer.alloc(8, 0xff)]);
      expect(sniffImageType(broken)).toBe("image/heic");
      expect(await hasGpsTags(broken)).toBe(true);
    });

    it("true for a HEIC that names an Exif item exifr cannot find", async () => {
      // An `infe` entry: item id, protection index, then the item type `Exif` and a NUL-terminated name.
      const meta = Buffer.concat([Buffer.from([0, 0, 0, 40]), Buffer.from("meta", "latin1"), Buffer.alloc(4), Buffer.from([0, 0, 0, 0xff]), Buffer.from("iinfExif\0", "latin1"), Buffer.alloc(20, 0xee)]);
      expect(await hasGpsTags(Buffer.concat([ftyp, meta]))).toBe(true);
    });

    it("false for a JPEG whose XMP mentions exif:ExifVersion but has no EXIF block", async () => {
      const jpg = fixture("photo.jpg");
      const xmp = Buffer.from('<x:xmpmeta><rdf:Description exif:ExifVersion="0232"/></x:xmpmeta>', "latin1");
      const withXmp = Buffer.concat([jpg.subarray(0, jpg.length - 2), xmp, jpg.subarray(jpg.length - 2)]);
      expect(sniffImageType(withXmp)).toBe("image/jpeg");
      expect(await hasGpsTags(withXmp)).toBe(false);
    });

    it("false for a HEIC with no EXIF marker at all", async () => {
      expect(await hasGpsTags(Buffer.concat([ftyp, Buffer.alloc(64, 0xee)]))).toBe(false);
    });
  });
});
