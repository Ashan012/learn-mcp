import { env } from "cloudflare:workers";
import { Client } from "pg";

/**
 * Opens a short-lived Neon client for one request. The connection string is a
 * Worker secret; it is read inside the request, never at module top level.
 *
 * The error listener is required: without it, a dropped connection emits an
 * `error` event that crashes the worker as an unhandled error instead of
 * being logged.
 */
export async function withNeon<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.DATABASE_URL });
  client.on("error", (error) => {
    console.error("Neon client error:", error.message);
  });

  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}
