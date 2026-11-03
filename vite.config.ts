import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
import { telegramWorkerCodec } from "./build/teleproto-codec.mjs";
export default defineConfig({ plugins: [telegramWorkerCodec(), cloudflare()] });
