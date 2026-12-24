import { defineCloudflareConfig } from "@opennextjs/cloudflare";
import staticAssetsIncrementalCache from "@opennextjs/cloudflare/overrides/incremental-cache/static-assets-incremental-cache";

// Every page is prerendered at build time and the app uses no ISR, on-demand revalidation or
// server-side data cache. The ready-made pages are served from the static assets, without
// starting the Next.js server for each visit; no R2/KV/D1 bindings are needed.
export default defineCloudflareConfig({
  incrementalCache: staticAssetsIncrementalCache,
  enableCacheInterception: true,
});
