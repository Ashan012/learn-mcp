import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";
import { searchSalesPolicy, SIMILARITY_THRESHOLD, type Embedder } from "../src/retrieval.ts";
import { testEmbedder } from "../src/test-embedder.ts";
import { workersAiEmbedder } from "./workers-ai.ts";

// Runs the fixed retrieval question set in evals/retrieval.json against the
// database in DATABASE_URL and reports two numbers: how many answerable
// questions found their expected document and line in the top three, and how
// many off-topic questions correctly abstained. The run fails (exit code 1)
// if either number is below the minimum in the question set, so a change that
// makes retrieval worse fails the build before a user sees a wrong citation.
//
//   npm run eval:retrieval             the real model (WORKERS_AI_API_TOKEN)
//   EMBEDDER=test npm run eval:retrieval   the offline test embedder (CI)

type ExpectedPassage = { documentId: string; line: number };
type EvalQuestion = {
  id: number;
  orgId: string;
  question: string;
  expect: ExpectedPassage | "abstain";
};
type EvalFile = {
  model: string;
  require: { foundInTopThree: number; abstainedCorrectly: number };
  questions: EvalQuestion[];
};

async function inTenant<T>(
  client: Client,
  orgId: string,
  fn: () => Promise<T>,
): Promise<T> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await fn();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error("DATABASE_URL is not set. Put it in .dev.vars or the shell.");
    process.exit(1);
  }

  const evalFile = JSON.parse(
    readFileSync(join(process.cwd(), "evals", "retrieval.json"), "utf8"),
  ) as EvalFile;

  const useTestEmbedder = process.env.EMBEDDER === "test";
  const embed: Embedder = useTestEmbedder ? testEmbedder : workersAiEmbedder();
  const embedderLabel = useTestEmbedder ? "deterministic test embedder" : evalFile.model;

  console.log(
    `Retrieval eval: ${evalFile.questions.length} questions, ${embedderLabel}, threshold ${SIMILARITY_THRESHOLD}`,
  );

  const client = new Client({ connectionString });
  client.on("error", (error) => console.error("Eval client error:", error.message));
  await client.connect();

  let answerable = 0;
  let foundInTopThree = 0;
  let abstainable = 0;
  let abstainedCorrectly = 0;

  try {
    for (const item of evalFile.questions) {
      const result = await inTenant(client, item.orgId, () =>
        searchSalesPolicy(client, item.orgId, item.question, embed),
      );

      if (item.expect === "abstain") {
        abstainable += 1;
        const ok = result.abstained;
        if (ok) abstainedCorrectly += 1;
        const top =
          result.passages[0] !== undefined
            ? `top ${result.passages[0].documentId}:${result.passages[0].line} (${result.passages[0].similarity})`
            : "no passages";
        console.log(
          `  ${ok ? "ABSTAIN OK  " : "ABSTAIN MISS"} #${item.id} [${item.orgId}] ${item.question} -> ${top}`,
        );
      } else {
        answerable += 1;
        const expected = item.expect;
        const ok =
          !result.abstained &&
          result.passages.some(
            (passage) =>
              passage.documentId === expected.documentId && passage.line === expected.line,
          );
        if (ok) foundInTopThree += 1;
        const returned =
          result.passages.length === 0
            ? "abstained"
            : result.passages
                .map((p) => `${p.documentId}:${p.line} (${p.similarity})`)
                .join(", ");
        console.log(
          `  ${ok ? "HIT       " : "MISS      "} #${item.id} [${item.orgId}] ${item.question} -> ${returned}; expected ${expected.documentId}:${expected.line}`,
        );
      }
    }
  } finally {
    await client.end().catch(() => {});
  }

  console.log("");
  console.log(
    `Found in the top three: ${foundInTopThree}/${answerable} (require ${evalFile.require.foundInTopThree})`,
  );
  console.log(
    `Correct abstentions:    ${abstainedCorrectly}/${abstainable} (require ${evalFile.require.abstainedCorrectly})`,
  );

  const passed =
    foundInTopThree >= evalFile.require.foundInTopThree &&
    abstainedCorrectly >= evalFile.require.abstainedCorrectly;

  if (!passed) {
    console.error("Retrieval eval failed: retrieval got worse than the required minimum.");
    process.exit(1);
  }
  console.log("Retrieval eval passed.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
