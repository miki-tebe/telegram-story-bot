import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_VIDEO_BYTES, videoUpload } from "../src/upload.ts";

const signal = () => new AbortController().signal;
async function* bytes(...sizes: number[]) {
  for (const size of sizes) yield new Uint8Array(size).fill(42);
}
test("streamed multipart preserves the file, fields and exact content length", async () => {
  const upload = videoUpload(5, bytes(2, 3), 5, "story_1.mp4", signal());
  const response = new Response(upload.body, { headers: { "Content-Type": upload.contentType } });
  const [raw, form] = await Promise.all([response.clone().arrayBuffer(), response.formData()]);
  assert.equal(raw.byteLength, upload.length);
  assert.equal(form.get("chat_id"), "5");
  assert.equal(form.get("supports_streaming"), "true");
  const video = form.get("video") as File;
  assert.equal(video.name, "story_1.mp4");
  assert.equal(video.type, "video/mp4");
  assert.deepEqual([...new Uint8Array(await video.arrayBuffer())], [42, 42, 42, 42, 42]);
});
test("backpressure prevents eager downloads and cancellation closes the source", async () => {
  let produced = 0; let closed = false;
  async function* source() {
    try { for (let i = 0; i < 100; i++) { produced++; yield new Uint8Array(1024); } }
    finally { closed = true; }
  }
  const upload = videoUpload(5, source(), 100 * 1024, "story.mp4", signal());
  assert.equal(produced, 0);
  const reader = upload.body.getReader();
  await reader.read(); // Multipart prefix; no file bytes downloaded yet.
  assert.equal(produced, 0);
  await reader.read();
  assert.equal(produced, 1);
  await reader.cancel();
  assert.equal(produced, 1);
  assert.equal(closed, true);
});
test("truncated, oversized and failed downloads do not finish an upload", async () => {
  for (const [source, expected] of [[bytes(4), /Incomplete/], [bytes(6), /exceeds/], [(async function* () { yield new Uint8Array(2); throw new Error("download failed"); })(), /download failed/]] as const) {
    const upload = videoUpload(5, source, 5, "story.mp4", signal());
    await assert.rejects(new Response(upload.body).arrayBuffer(), expected);
  }
});
test("rejects invalid sizes before downloading and accepts the 50 MB boundary", () => {
  for (const size of [0, -1, 1.5, NaN, MAX_VIDEO_BYTES + 1]) {
    assert.throws(() => videoUpload(5, bytes(1), size, "story.mp4", signal()), /Unsupported/);
  }
  assert.ok(videoUpload(5, bytes(), MAX_VIDEO_BYTES, "story.mp4", signal()).length > MAX_VIDEO_BYTES);
});
test("aborting stops further download reads", async () => {
  const abort = new AbortController();
  const upload = videoUpload(5, bytes(5), 5, "story.mp4", abort.signal);
  const reader = upload.body.getReader();
  await reader.read();
  abort.abort();
  await assert.rejects(reader.read(), { name: "AbortError" });
});
