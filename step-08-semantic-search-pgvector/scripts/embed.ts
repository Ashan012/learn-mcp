import { Client } from "pg";
import { addPolicyDocument } from "../src/retrieval.ts";
import { testEmbedder } from "../src/test-embedder.ts";
import { toVectorLiteral } from "../src/vectors.ts";
import { documentContent, embedTargets } from "./policies.ts";
import { workersAiEmbedder } from "./workers-ai.ts";

// Loads the sample sales policies and embeds product descriptions.
//
//   npm run embed                      demo + acme (the two sample companies)
//   npm run embed -- <orgId> [<orgId>] your own companies instead: the first
//                                      gets the standard policies, the second
//                                      the stricter set
//
// The script runs on your computer, so it embeds through the Workers AI REST
// API with WORKERS_AI_API_TOKEN from .dev.vars. The Worker embeds questions
// with the same model (bge-m3) through its AI binding, so passages and
// questions are comparable: two models make vectors that cannot be compared,
// even when both have 1,024 numbers.

async function setCompany(client: Client, orgId: string): Promise<void> {
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
}

async function inTenant<T>(
  client: Client,
  orgId: string,
  fn: () => Promise<T>,
): Promise<T> {
  await client.query("BEGIN");
  try {
    await setCompany(client, orgId);
    const result = await fn();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

/**
 * Embeds every product description of one company that has no embedding yet
 * (or all of them with --reembed). The description column is filled by the
 * step 8 migration for the sample products; products copied by db:seed keep
 * their description.
 */
async function embedMissingProducts(
  client: Client,
  orgId: string,
  embed: (texts: string[]) => Promise<number[][]>,
  reembed: boolean,
): Promise<number> {
  return inTenant(client, orgId, async () => {
    const products = await client.query<{ product_id: number; description: string }>(
      `SELECT product_id, description
       FROM public.products
       WHERE org_id = $1 AND description IS NOT NULL
         AND ($2::boolean OR description_embedding IS NULL)
       ORDER BY product_id`,
      [orgId, reembed],
    );
    if (products.rows.length === 0) return 0;

    const vectors = await embed(products.rows.map((row) => row.description));
    await client.query(
      `UPDATE public.products p
       SET description_embedding = v.embedding::vector
       FROM unnest($2::int[], $3::text[]) AS v(product_id, embedding)
       WHERE p.org_id = $1 AND p.product_id = v.product_id`,
      [
        orgId,
        products.rows.map((row) => row.product_id),
        vectors.map((vector) => toVectorLiteral(vector)),
      ],
    );
    return products.rows.length;
  });
}

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error("DATABASE_URL is not set. Put it in .dev.vars or the shell.");
    process.exit(1);
  }

  const args = process.argv.slice(2);
  const reembed = args.includes("--reembed");
  const targets = embedTargets(args.filter((arg) => arg !== "--reembed"));

  // EMBEDDER=test uses the deterministic offline embedder, so CI can load
  // passages and run the eval without a token or a network call. The real
  // model is the default.
  const useTestEmbedder = process.env.EMBEDDER === "test";
  const embed = useTestEmbedder ? testEmbedder : workersAiEmbedder();
  console.log(
    useTestEmbedder
      ? "Embedding with the deterministic test embedder."
      : "Embedding with bge-m3 on Workers AI.",
  );

  const client = new Client({ connectionString });
  client.on("error", (error) => console.error("Embed client error:", error.message));
  await client.connect();

  try {
    for (const target of targets) {
      console.log(`\nCompany ${target.orgId} (${target.policy.name} policies):`);
      for (const document of target.policy.documents) {
        const result = await inTenant(client, target.orgId, () =>
          addPolicyDocument(
            client,
            target.orgId,
            "embed-script",
            {
              documentId: document.documentId,
              title: document.title,
              content: documentContent(document),
            },
            embed,
          ),
        );
        console.log(
          `  ${result.title} (${result.documentId}): version ${result.version}, ${result.passages} passage(s)`,
        );
      }

      const products = await embedMissingProducts(client, target.orgId, embed, reembed);
      console.log(
        products === 0
          ? "  No product descriptions to embed for this company."
          : `  Embedded ${products} product description(s).`,
      );
    }
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
