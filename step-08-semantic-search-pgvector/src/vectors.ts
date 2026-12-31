// Helpers shared by the Worker and the scripts: the embedding size every
// vector must have, and how a vector is sent to Postgres.

export const EMBEDDING_DIMENSIONS = 1024;

export class EmbeddingError extends Error {}

/**
 * Fails loudly when a model or fake embedder returns something other than one
 * vector of 1,024 numbers per text. A wrong length would later be refused by
 * the vector(1024) column, far from the code that caused it.
 */
export function assertVectors(vectors: unknown, expectedCount: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw new EmbeddingError(
      `Expected ${expectedCount} embedding(s), got ${Array.isArray(vectors) ? vectors.length : "none"}.`,
    );
  }
  for (const vector of vectors) {
    if (
      !Array.isArray(vector) ||
      vector.length !== EMBEDDING_DIMENSIONS ||
      !vector.every((value) => typeof value === "number" && Number.isFinite(value))
    ) {
      const length = Array.isArray(vector) ? vector.length : "no";
      throw new EmbeddingError(
        `Every embedding must have ${EMBEDDING_DIMENSIONS} numbers, got ${length}.`,
      );
    }
  }
  return vectors as number[][];
}

/** Formats a vector for pgvector's text input, for example "[0.1,0.2,...]". */
export function toVectorLiteral(vector: number[]): string {
  return `[${vector.join(",")}]`;
}
