/**
 * A small version of a photo for the approval card. The card has room for 200 kB in all, a photo from a
 * phone is easily twenty times that. Only for looking at: what is sent is always the original file.
 */

/** Room for the picture inside the 200 kB of a card, as binary (base64 adds a third). */
const MAX_BYTES = 135 * 1024;

/** Only these reach the image library, whatever the upload service called the file. */
function isPhoto(b: Buffer): boolean {
  const head = b.subarray(0, 12).toString("latin1");
  return head.startsWith("\xff\xd8\xff") || head.startsWith("\x89PNG\r\n\x1a\n") || head.startsWith("GIF8") || (head.startsWith("RIFF") && head.endsWith("WEBP"));
}

/** The photo as a JPEG data URL, or null when it cannot be shown. Of an animation only the first frame. */
export async function kleineFoto(data: Buffer): Promise<{ url: string; beweegt: boolean } | null> {
  if (!isPhoto(data)) return null;
  try {
    // Installed under its own name on purpose: Baileys looks for "sharp" and would then send its own
    // thumbnails along, also with the older tools. Loaded here, so the server starts without it.
    const { default: sharp } = await import("sharp-voorbeeld");
    sharp.cache(false);
    sharp.concurrency(1);
    // The library does not see that a PNG moves: that is in an acTL block before the first image data.
    const apng = data.subarray(0, Math.max(0, data.indexOf("IDAT"))).includes("acTL");
    const beweegt = apng || ((await sharp(data).metadata()).pages ?? 1) > 1;
    for (const [size, quality] of [[1000, 75], [800, 65], [600, 55], [400, 50]] as const) {
      const out = await sharp(data, { limitInputPixels: 100_000_000 })
        .rotate()
        .resize(size, size, { fit: "inside", withoutEnlargement: true })
        .flatten({ background: "#ffffff" })
        .jpeg({ quality })
        .timeout({ seconds: 15 })
        .toBuffer();
      if (out.length <= MAX_BYTES) return { url: `data:image/jpeg;base64,${out.toString("base64")}`, beweegt };
    }
  } catch {
    /* damaged or too large: the card says it cannot be shown */
  }
  return null;
}
