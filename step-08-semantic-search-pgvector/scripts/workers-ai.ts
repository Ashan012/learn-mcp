import { assertVectors } from "../src/vectors.ts";

// Embeds text from a script on your computer, where there is no AI binding:
// it calls the Workers AI REST API with an API token. The Worker itself uses
// its AI binding instead, so it holds no token.
//
// The token lives in .dev.vars as WORKERS_AI_API_TOKEN, not as
// CLOUDFLARE_API_TOKEN, because the Cloudflare CLI reads CLOUDFLARE_API_TOKEN
// for deploys and a Workers-AI-only token cannot deploy.

export const EMBEDDING_MODEL = "@cf/baai/bge-m3";

const BATCH_SIZE = 20;

export type Embedder = (texts: string[]) => Promise<number[][]>;

export function workersAiEmbedder(): Embedder {
  const token = process.env.WORKERS_AI_API_TOKEN;
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!token) {
    throw new Error(
      "WORKERS_AI_API_TOKEN is not set. Put a Workers AI Read API token in .dev.vars (or the shell).",
    );
  }
  if (!accountId) {
    throw new Error(
      "CLOUDFLARE_ACCOUNT_ID is not set. Put your Cloudflare account id in .dev.vars (or the shell).",
    );
  }

  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${EMBEDDING_MODEL}`;

  return async (texts) => {
    const vectors: number[][] = [];
    for (let start = 0; start < texts.length; start += BATCH_SIZE) {
      const batch = texts.slice(start, start + BATCH_SIZE);
      const response = await fetch(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ text: batch }),
      });
      const body = (await response.json().catch(() => null)) as {
        success?: boolean;
        result?: { data?: unknown };
        errors?: Array<{ message?: string }>;
      } | null;

      if (!response.ok || !body?.success) {
        const reason = body?.errors?.[0]?.message ?? `HTTP ${response.status}`;
        throw new Error(`Workers AI embedding request failed: ${reason}`);
      }
      vectors.push(...assertVectors(body.result?.data, batch.length));
    }
    return vectors;
  };
}
