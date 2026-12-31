import { assertVectors, EMBEDDING_DIMENSIONS } from "./vectors.ts";

// A deterministic embedder for tests and CI: no network, no token, the same
// numbers every time. It is a hashing bag of words, not a language model: each
// word is hashed to one of the 1,024 dimensions, so texts that share words
// get similar vectors and texts without a word in common get near zero.
// Questions in the retrieval question set reuse the key words of the passage
// they should find, so the eval shows that tenancy, citations and the
// threshold work without measuring how well a real model matches meaning.

const STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "but", "if", "then", "than", "of", "to", "in",
  "on", "at", "for", "from", "by", "with", "as", "is", "are", "was", "were",
  "be", "been", "being", "am", "do", "does", "did", "has", "have", "had",
  "can", "could", "may", "might", "must", "shall", "should", "will", "would",
  "i", "we", "you", "your", "our", "their", "its", "it", "this", "that",
  "these", "those", "there", "here", "what", "which", "who", "whom", "when",
  "where", "why", "how", "not", "no", "so",
]);

function stem(token: string): string {
  if (token.length > 5 && token.endsWith("ing")) return token.slice(0, -3);
  if (token.length > 5 && token.endsWith("ies")) return `${token.slice(0, -3)}y`;
  if (token.length > 4 && token.endsWith("ed")) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith("s") && !token.endsWith("ss")) {
    return token.slice(0, -1);
  }
  return token;
}

function tokens(text: string): string[] {
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return words.filter((word) => !STOPWORDS.has(word)).map(stem);
}

// FNV-1a, a small hash with no dependencies, so the same word lands in the
// same dimension in every run, on every machine.
function hash(word: string): number {
  let value = 0x811c9dc5;
  for (let index = 0; index < word.length; index += 1) {
    value ^= word.charCodeAt(index);
    value = Math.imul(value, 0x01000193) >>> 0;
  }
  return value;
}

export function hashEmbedding(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  let seenAny = false;
  for (const word of tokens(text)) {
    vector[hash(word) % EMBEDDING_DIMENSIONS] += 1;
    seenAny = true;
  }
  if (!seenAny) {
    // A zero vector has no direction, so cosine distance would be NaN. Point
    // it along the first axis instead: it is then far from every real text.
    vector[0] = 1;
    return vector;
  }
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  return vector.map((value) => value / norm);
}

export async function testEmbedder(texts: string[]): Promise<number[][]> {
  return assertVectors(
    texts.map(hashEmbedding),
    texts.length,
  );
}
