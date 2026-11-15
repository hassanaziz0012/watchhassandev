import { defineCloudflareConfig } from "@opennextjs/cloudflare";

// No incremental cache binding on purpose: the app has no ISR/revalidation that needs
// persistence, and skipping R2/KV keeps the deployment entirely inside the free tier.
export default defineCloudflareConfig({});
