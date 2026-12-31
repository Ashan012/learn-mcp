// DATABASE_URL is passed to the test runtime by vitest.config.ts and is not a
// binding of the deployed Worker, whose data access goes through HYPERDRIVE.
declare namespace Cloudflare {
  interface Env {
    DATABASE_URL: string;
    ENTERPRISE_DATABASE_URL?: string;
    // Set to "test" by vitest.config.ts; the deployed Worker uses its
    // EMBEDDER var from cloudflare.config.ts.
    EMBEDDER: string;
  }
}
