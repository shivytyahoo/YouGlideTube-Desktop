/**
 * Lightest stream first, as on mobile: AV1 carries a height in the fewest
 * bits, then VP9, then H.264. Decode capability is a separate gate
 * (`isMseDecodable` and the player's supported-quality filter): a codec this
 * machine cannot decode — VP9/AV1 on a Linux WebKitGTK install without the
 * GStreamer plugins, say — is ruled out there, and H.264 remains the decode
 * fallback. It is never a reason to prefer the heaviest stream on a machine
 * that decodes all three.
 */
export function codecRank(mime?: string | null): number {
  const value = mime?.toLowerCase() ?? "";
  if (value.includes("av01") || value.includes("av1")) return 0;
  if (value.includes("vp9") || value.includes("vp09")) return 1;
  if (value.includes("avc1") || value.includes("avc3") || value.includes("h264")) return 2;
  return 3;
}

/** Lightest first: the order an automatic fallback walks. */
export const VIDEO_CODECS = ["AV1", "VP9", "H.264"] as const;

/**
 * Whether MSE here can decode this mime type. Without MSE to ask (a direct
 * progressive element, a test environment) nothing is ruled out: the element
 * itself and the source-mode fallback decide. The shorthand `vp9` codec
 * string some responses carry is not a valid MSE type, so it is spelled out
 * before asking, as the player does for its supported-quality filter.
 */
export function isMseDecodable(mime?: string | null): boolean {
  if (!mime) return true;
  if (typeof MediaSource === "undefined" || typeof MediaSource.isTypeSupported !== "function") {
    return true;
  }
  const normalized = mime.replace(/codecs\s*=\s*"?vp9"?/i, 'codecs="vp09.00.10.08"');
  try {
    return MediaSource.isTypeSupported(normalized);
  } catch {
    return true;
  }
}

/**
 * The codec to try when the preferred one cannot play a video: the user's
 * fallback choice, unless it is Auto or the same as the preferred codec, in
 * which case the lightest other codec. Never the preferred codec.
 */
export function effectiveFallbackCodec(preferred: string, fallback: string): string {
  const usable = fallback !== "Auto" && fallback !== preferred && (VIDEO_CODECS as readonly string[]).includes(fallback);
  if (usable) return fallback;
  return VIDEO_CODECS.find((codec) => codec !== preferred) ?? "H.264";
}
