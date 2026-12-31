import { env } from "cloudflare:workers";
import { testEmbedder } from "./test-embedder";
import { assertVectors } from "./vectors";

// The Worker's embedder. Questions and stored passages must use the same
// model: two models make vectors that cannot be compared, even when both have
// 1,024 numbers. bge-m3 runs on Workers AI through the AI binding, so the
// Worker needs no API token.
export const EMBEDDING_MODEL = "@cf/baai/bge-m3";

export type Embedder = (texts: string[]) => Promise<number[][]>;

/** True when the test embedder is selected by the EMBEDDER variable. */
export function usingTestEmbedder(): boolean {
  return env.EMBEDDER === "test";
}

async function realEmbedder(texts: string[]): Promise<number[][]> {
  const result = (await env.AI.run(EMBEDDING_MODEL, { text: texts })) as {
    data?: unknown;
  };
  return assertVectors(result?.data, texts.length);
}

/**
 * Embeds texts with bge-m3, or with the deterministic test embedder when the
 * environment sets EMBEDDER=test (unit tests and CI). Failures throw, so a
 * tool call reports an error instead of silently searching with nothing.
 */
export const embedTexts: Embedder = async (texts) => {
  if (texts.length === 0) return [];
  if (usingTestEmbedder()) return testEmbedder(texts);
  return realEmbedder(texts);
};
