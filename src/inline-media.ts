export const INLINE_MEDIA_LIMITS = { "video/mp4": 20_000_000, "image/jpeg": 5_000_000 };
export type InlineMime = keyof typeof INLINE_MEDIA_LIMITS;
