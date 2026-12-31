import type { Client } from "pg";
import { toVectorLiteral } from "./vectors.ts";

// Search by meaning over each company's own documents and products. Every
// query runs inside forTenant() with the company set, and every statement
// also filters on org_id, so row-level security and the query itself agree:
// a search can never return another company's passage or product.
//
// The embedder is passed in so the Worker uses Workers AI (src/embed.ts)
// while tests and the eval script can use the deterministic test embedder.

export type Embedder = (texts: string[]) => Promise<number[][]>;

/** Lowest similarity a passage or product needs to be returned. Tuned with
 * evals/retrieval.json (found in the top three, and abstaining correctly). */
export const SIMILARITY_THRESHOLD = 0.55;

export const MAX_POLICY_RESULTS = 3;

export type PolicyPassage = {
  documentId: string;
  title: string;
  line: number;
  content: string;
  similarity: number;
};

export type PolicySearchResult = {
  abstained: boolean;
  passages: PolicyPassage[];
  message: string;
};

export const ABSTAIN_MESSAGE =
  "The signed-in company's sales policies do not cover this question. Tell the user the policies do not cover it and suggest they ask their manager. Do not guess and do not call again with other words.";

/**
 * Embeds the question and returns up to three passages from the signed-in
 * company whose similarity is at or above the threshold. Below it, returns no
 * passages and abstained: true, so the model says the policies don't cover it.
 */
export async function searchSalesPolicy(
  client: Client,
  orgId: string,
  question: string,
  embed: Embedder,
): Promise<PolicySearchResult> {
  const [vector] = await embed([question]);
  const literal = toVectorLiteral(vector!);

  const result = await client.query<{
    documentId: string;
    title: string;
    line: number;
    content: string;
    similarity: number;
  }>(
    `SELECT p.document_id AS "documentId",
            d.title,
            p.line,
            p.content,
            (1 - (p.embedding <=> $2::vector))::float8 AS similarity
     FROM public.policy_passages p
     JOIN public.policy_documents d
       ON d.org_id = p.org_id AND d.document_id = p.document_id
     WHERE p.org_id = $1
       AND (1 - (p.embedding <=> $2::vector)) >= $3
     ORDER BY p.embedding <=> $2::vector
     LIMIT $4`,
    [orgId, literal, SIMILARITY_THRESHOLD, MAX_POLICY_RESULTS],
  );

  if (result.rows.length === 0) {
    return { abstained: true, passages: [], message: ABSTAIN_MESSAGE };
  }

  const passages = result.rows.map((row) => ({
    documentId: row.documentId,
    title: row.title,
    line: row.line,
    content: row.content,
    similarity: Math.round(row.similarity * 10000) / 10000,
  }));

  return {
    abstained: false,
    passages,
    message: `Found ${passages.length} passage(s) for the signed-in company. Cite each passage by its document title and line number.`,
  };
}

export type ProductMatch = {
  productId: number;
  name: string;
  description: string;
  category: string;
  listPrice: number;
  similarity: number;
};

export type ProductSearchResult = {
  abstained: boolean;
  products: ProductMatch[];
  message: string;
};

/**
 * Finds the products whose descriptions are closest in meaning to the query,
 * for the signed-in company only. Below the threshold it abstains instead of
 * offering a product that does not fit.
 */
export async function findProducts(
  client: Client,
  orgId: string,
  query: string,
  embed: Embedder,
  limit: number,
): Promise<ProductSearchResult> {
  const [vector] = await embed([query]);
  const literal = toVectorLiteral(vector!);

  const result = await client.query<{
    productId: number;
    name: string;
    description: string;
    category: string;
    listPrice: number;
    similarity: number;
  }>(
    `SELECT p.product_id AS "productId",
            p.name,
            p.description,
            c.name AS category,
            p.list_price::float8 AS "listPrice",
            (1 - (p.description_embedding <=> $2::vector))::float8 AS similarity
     FROM public.products p
     JOIN public.categories c
       ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = $1
       AND p.description_embedding IS NOT NULL
       AND (1 - (p.description_embedding <=> $2::vector)) >= $3
     ORDER BY p.description_embedding <=> $2::vector
     LIMIT $4`,
    [orgId, literal, SIMILARITY_THRESHOLD, limit],
  );

  if (result.rows.length === 0) {
    return {
      abstained: true,
      products: [],
      message:
        "No product description is close enough to that search. Tell the user nothing in the catalog matches; do not pick a product anyway.",
    };
  }

  const products = result.rows.map((row) => ({
    productId: row.productId,
    name: row.name,
    description: row.description,
    category: row.category,
    listPrice: row.listPrice,
    similarity: Math.round(row.similarity * 10000) / 10000,
  }));

  return {
    abstained: false,
    products,
    message: `Found ${products.length} product(s) for the signed-in company. Mention the product by name and describe it from its description.`,
  };
}

export class PolicyInputError extends Error {}

export const MAX_DOCUMENT_CHARS = 20_000;
export const MAX_POLICY_RULES = 60;

export type PolicyRule = { line: number; text: string };

/**
 * Splits a policy document into one passage per rule. Each non-empty line is
 * one rule; an optional "3. " or "3) " prefix sets the rule's line number,
 * otherwise lines are numbered 1, 2, 3 in order. Rule numbers must be unique
 * and in range, so every citation points at exactly one passage.
 */
export function splitPolicyRules(content: string): PolicyRule[] {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    throw new PolicyInputError("The document has no rules. Put one rule on each line.");
  }
  if (lines.length > MAX_POLICY_RULES) {
    throw new PolicyInputError(
      `The document has ${lines.length} rules; the limit is ${MAX_POLICY_RULES}. Split it into smaller documents.`,
    );
  }

  const rules: PolicyRule[] = [];
  const seen = new Set<number>();
  lines.forEach((raw, index) => {
    const match = raw.match(/^(\d{1,4})[.)]\s+(.*)$/);
    const line = match ? Number(match[1]) : index + 1;
    const text = (match ? match[2]! : raw).trim();

    if (text.length === 0) {
      throw new PolicyInputError(`Rule ${line} is empty.`);
    }
    if (text.length > 2000) {
      throw new PolicyInputError(
        `Rule ${line} is ${text.length} characters; one rule may be at most 2000 characters.`,
      );
    }
    if (line < 1 || line > 1000) {
      throw new PolicyInputError("Rule numbers must be between 1 and 1000.");
    }
    if (seen.has(line)) {
      throw new PolicyInputError(
        `Rule number ${line} appears more than once. Number each rule once.`,
      );
    }
    seen.add(line);
    rules.push({ line, text });
  });

  return rules;
}

export type PolicyDocumentInput = {
  documentId: string;
  title: string;
  content: string;
};

export type PolicyDocumentResult = {
  documentId: string;
  title: string;
  version: number;
  passages: number;
};

/**
 * Replaces a company's policy document with a new version: splits it into one
 * passage per rule, embeds every passage, and in one transaction writes the
 * document row and its passages. The previous version's passages are deleted
 * in the same transaction, so a failed embed or insert leaves it untouched.
 */
export async function addPolicyDocument(
  client: Client,
  orgId: string,
  userId: string,
  input: PolicyDocumentInput,
  embed: Embedder,
): Promise<PolicyDocumentResult> {
  if (input.content.length > MAX_DOCUMENT_CHARS) {
    throw new PolicyInputError(
      `The document is ${input.content.length} characters; the limit is ${MAX_DOCUMENT_CHARS}. Split it into smaller documents.`,
    );
  }

  const rules = splitPolicyRules(input.content);
  const embeddings = await embed(rules.map((rule) => rule.text));

  const existing = await client.query<{ version: number }>(
    "SELECT version FROM public.policy_documents WHERE org_id = $1 AND document_id = $2",
    [orgId, input.documentId],
  );
  const version = (existing.rows[0]?.version ?? 0) + 1;

  await client.query(
    `INSERT INTO public.policy_documents
       (org_id, document_id, title, version, updated_at, updated_by)
     VALUES ($1, $2, $3, $4, now(), $5)
     ON CONFLICT (org_id, document_id) DO UPDATE SET
       title = EXCLUDED.title,
       version = EXCLUDED.version,
       updated_at = now(),
       updated_by = EXCLUDED.updated_by`,
    [orgId, input.documentId, input.title, version, userId],
  );

  await client.query(
    "DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2",
    [orgId, input.documentId],
  );

  await client.query(
    `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
     SELECT $1, $2, r.line, r.content, r.embedding::vector
     FROM unnest($3::int[], $4::text[], $5::text[]) AS r(line, content, embedding)`,
    [
      orgId,
      input.documentId,
      rules.map((rule) => rule.line),
      rules.map((rule) => rule.text),
      embeddings.map((vector) => toVectorLiteral(vector)),
    ],
  );

  return {
    documentId: input.documentId,
    title: input.title,
    version,
    passages: rules.length,
  };
}
