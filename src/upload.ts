export const MAX_VIDEO_BYTES = 50 * 1024 * 1024;

// Encode multipart incrementally: only a download chunk and small framing
// strings are held in memory. Pull-based reads preserve upload backpressure.
export function videoUpload(chat: number, chunks: AsyncIterable<Uint8Array>, size: number, name: string, signal: AbortSignal, caption?: string) {
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_VIDEO_BYTES) throw new Error("Unsupported video size");
  const boundary = `story_${crypto.randomUUID()}`;
  const filename = name.replace(/[^a-zA-Z0-9_.-]/g, "_");
  const encoder = new TextEncoder();
  const prefix = encoder.encode(
    `--${boundary}\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n${chat}\r\n`
    + `--${boundary}\r\nContent-Disposition: form-data; name="supports_streaming"\r\n\r\ntrue\r\n`
    + (caption ? `--${boundary}\r\nContent-Disposition: form-data; name="caption"\r\n\r\n${caption}\r\n` : "")
    + `--${boundary}\r\nContent-Disposition: form-data; name="video"; filename="${filename}"\r\nContent-Type: video/mp4\r\n\r\n`,
  );
  const suffix = encoder.encode(`\r\n--${boundary}--\r\n`);
  async function* parts() {
    signal.throwIfAborted();
    yield prefix;
    let bytes = 0;
    for await (const chunk of chunks) {
      signal.throwIfAborted();
      bytes += chunk.byteLength;
      if (bytes > size) throw new Error("Video exceeds declared size");
      if (chunk.byteLength) yield chunk;
    }
    if (bytes !== size) throw new Error("Incomplete video download");
    yield suffix;
  }
  const iterator = parts();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await iterator.next();
        if (done) controller.close(); else controller.enqueue(value);
      } catch (error) { controller.error(error); }
    },
    async cancel() { await iterator.return(); },
  }, { highWaterMark: 0 });
  return { body, contentType: `multipart/form-data; boundary=${boundary}`, length: prefix.byteLength + size + suffix.byteLength };
}
