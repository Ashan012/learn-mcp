import { env } from "cloudflare:workers";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { documentContent, STANDARD_POLICY, STRICT_POLICY } from "../scripts/policies";
import {
  ABSTAIN_MESSAGE,
  addPolicyDocument,
  SIMILARITY_THRESHOLD,
  splitPolicyRules,
} from "../src/retrieval";
import { hashEmbedding, testEmbedder } from "../src/test-embedder";
import {
  assertVectors,
  EMBEDDING_DIMENSIONS,
  EmbeddingError,
  toVectorLiteral,
} from "../src/vectors";
import { authFor, callTool, rpc, seedMembership, type McpReply } from "./support";

// Search by meaning in the real test database (book lessons 19.13 to 19.16):
// passages cite their document and line, abstain below the threshold, stay
// inside the signed-in company, and an admin can add or replace a document.
// The tests use the deterministic test embedder (EMBEDDER=test), so they need
// no network and no Workers AI token.

const RUN = crypto.randomUUID().slice(0, 8);
const ORG_A = `retrieval-${RUN}-a`;
const ORG_B = `retrieval-${RUN}-b`;

const ADMIN_A = `retrieval-${RUN}-admin-a`;
const MEMBER_A = `retrieval-${RUN}-member-a`;
const ADMIN_B = `retrieval-${RUN}-admin-b`;

const asA = authFor(ADMIN_A, ORG_A);
const asMemberA = authFor(MEMBER_A, ORG_A);
const asB = authFor(ADMIN_B, ORG_B);
let nextId = 0;
const id = () => ++nextId;

const CHAIR_DESCRIPTION =
  "A padded swivel chair on wheels, adjustable for height, for sitting at a desk all day.";
const FRIDGE_DESCRIPTION =
  "A refrigerated cabinet that keeps vaccines cold for storage in a clinic.";

type PolicyPassage = {
  documentId: string;
  title: string;
  line: number;
  content: string;
  similarity: number;
};

type PolicyResult = {
  abstained: boolean;
  passages: PolicyPassage[];
  message: string;
};

type ProductResult = {
  abstained: boolean;
  products: Array<{
    productId: number;
    name: string;
    description: string;
    category: string;
    listPrice: number;
    similarity: number;
  }>;
  message: string;
};

let owner: Client;

function textOf(reply: McpReply): string {
  return reply.result?.content?.[0]?.text ?? "";
}

function structured<T>(reply: McpReply): T {
  return reply.result?.structuredContent as unknown as T;
}

async function inTenant<T>(orgId: string, fn: () => Promise<T>): Promise<T> {
  await owner.query("BEGIN");
  try {
    await owner.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await fn();
    await owner.query("COMMIT");
    return result;
  } catch (error) {
    await owner.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

async function seedPolicySet(orgId: string, policy: typeof STANDARD_POLICY): Promise<void> {
  for (const document of policy.documents) {
    await inTenant(orgId, () =>
      addPolicyDocument(
        owner,
        orgId,
        "test-seed",
        {
          documentId: document.documentId,
          title: document.title,
          content: documentContent(document),
        },
        testEmbedder,
      ),
    );
  }
}

async function seedProduct(
  orgId: string,
  name: string,
  price: number,
  category: string,
  description: string,
): Promise<void> {
  await inTenant(orgId, async () => {
    const inserted = await owner.query<{ category_id: number }>(
      "INSERT INTO categories (org_id, name) VALUES ($1, $2) RETURNING category_id",
      [orgId, category],
    );
    await owner.query(
      `INSERT INTO products
         (org_id, name, list_price, category_id, description, description_embedding)
       VALUES ($1, $2, $3, $4, $5, $6::vector)`,
      [
        orgId,
        name,
        price,
        inserted.rows[0]!.category_id,
        description,
        toVectorLiteral(hashEmbedding(description)),
      ],
    );
  });
}

async function deleteOrg(orgId: string): Promise<void> {
  await inTenant(orgId, async () => {
    for (const table of [
      "policy_passages",
      "policy_documents",
      "products",
      "categories",
    ]) {
      await owner.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgId]);
    }
  });
}

beforeAll(async () => {
  owner = new Client({ connectionString: env.DATABASE_URL });
  owner.on("error", () => {});
  await owner.connect();

  await seedMembership(ADMIN_A, ORG_A, "admin");
  await seedMembership(MEMBER_A, ORG_A, "member");
  await seedMembership(ADMIN_B, ORG_B, "admin");

  // Company A gets the standard policies, company B the stricter set, so the
  // same question gets each company's own rule.
  await seedPolicySet(ORG_A, STANDARD_POLICY);
  await seedPolicySet(ORG_B, STRICT_POLICY);

  // A rule that exists only in company B, to prove A's search never finds it.
  await inTenant(ORG_B, () =>
    addPolicyDocument(
      owner,
      ORG_B,
      "test-seed",
      {
        documentId: "loyalty",
        title: "Loyalty Programme",
        content:
          "1. Customers earn reward points on every purchase and can redeem them on their next order.",
      },
      testEmbedder,
    ),
  );

  await seedProduct(ORG_A, "Office Chair", 8500, "Furniture", CHAIR_DESCRIPTION);
  await seedProduct(ORG_B, "Vaccine Fridge", 42000, "Appliances", FRIDGE_DESCRIPTION);
});

afterAll(async () => {
  await deleteOrg(ORG_A).catch(() => {});
  await deleteOrg(ORG_B).catch(() => {});
  await owner.end().catch(() => {});
});

describe("search_sales_policy cites the rule it finds", () => {
  it("returns the matching rule with its document, line and similarity", async () => {
    const reply = await callTool(asA, id(), "search_sales_policy", {
      question: "How much discount can a new customer get on their first order?",
    });
    expect(reply.result?.isError).toBeFalsy();

    const result = structured<PolicyResult>(reply);
    expect(result.abstained).toBe(false);
    expect(result.passages.length).toBeGreaterThan(0);
    expect(result.passages.length).toBeLessThanOrEqual(3);

    const top = result.passages[0]!;
    expect(top.documentId).toBe("discounts");
    expect(top.title).toBe("Discount Policy");
    expect(top.line).toBe(2);
    expect(top.content).toContain("5 percent");
    expect(top.similarity).toBeGreaterThanOrEqual(SIMILARITY_THRESHOLD);
    expect(top.similarity).toBeLessThanOrEqual(1);
    for (const passage of result.passages) {
      expect(passage.similarity).toBeGreaterThanOrEqual(SIMILARITY_THRESHOLD);
    }

    const text = textOf(reply);
    expect(text).toContain("Discount Policy, line 2");
    expect(text).toContain("5 percent");
  });

  it("gives each company its own rule for the same question", async () => {
    const question = "How much discount can a new customer get on their first order?";

    const a = structured<PolicyResult>(
      await callTool(asA, id(), "search_sales_policy", { question }),
    );
    expect(a.abstained).toBe(false);
    expect(a.passages[0]?.content).toContain("5 percent");
    expect(a.passages[0]?.content).not.toContain("3 percent");

    const b = structured<PolicyResult>(
      await callTool(asB, id(), "search_sales_policy", { question }),
    );
    expect(b.abstained).toBe(false);
    expect(b.passages[0]?.documentId).toBe("discounts");
    expect(b.passages[0]?.line).toBe(2);
    expect(b.passages[0]?.content).toContain("3 percent");
    expect(b.passages[0]?.content).not.toContain("5 percent");
  });

  it("abstains below the threshold instead of offering the closest wrong rule", async () => {
    const reply = await callTool(asA, id(), "search_sales_policy", {
      question: "What is the warehouse holiday schedule for December?",
    });
    expect(reply.result?.isError).toBeFalsy();

    const result = structured<PolicyResult>(reply);
    expect(result.abstained).toBe(true);
    expect(result.passages).toEqual([]);
    expect(result.message).toBe(ABSTAIN_MESSAGE);
    expect(textOf(reply)).toContain("do not cover");
  });

  it("never returns another company's passage", async () => {
    const question = "How do customers earn reward points on purchases?";

    const asAWithout = await callTool(asA, id(), "search_sales_policy", { question });
    expect(asAWithout.result?.isError).toBeFalsy();
    const result = structured<PolicyResult>(asAWithout);
    expect(result.abstained).toBe(true);
    expect(result.passages).toEqual([]);
    expect(JSON.stringify(asAWithout)).not.toContain("reward points");

    const asBWith = await callTool(asB, id(), "search_sales_policy", { question });
    expect(asBWith.result?.isError).toBeFalsy();
    const found = structured<PolicyResult>(asBWith);
    expect(found.abstained).toBe(false);
    expect(found.passages[0]?.documentId).toBe("loyalty");
    expect(found.passages[0]?.content).toContain("reward points");
  });

  it("lets a member search, still inside their own company", async () => {
    const reply = await callTool(asMemberA, id(), "search_sales_policy", {
      question: "Within how many days must an unopened item be returned?",
    });
    expect(reply.result?.isError).toBeFalsy();
    const result = structured<PolicyResult>(reply);
    expect(result.abstained).toBe(false);
    expect(result.passages[0]?.documentId).toBe("returns");
    expect(result.passages[0]?.line).toBe(1);
    expect(result.passages[0]?.content).toContain("30 days");
  });
});

describe("find_products searches descriptions by meaning", () => {
  it("finds a product from a description of what the user wants", async () => {
    const reply = await callTool(asA, id(), "find_products", {
      query: "padded swivel chair for sitting at a desk all day",
      limit: 5,
    });
    expect(reply.result?.isError).toBeFalsy();

    const result = structured<ProductResult>(reply);
    expect(result.abstained).toBe(false);
    expect(result.products[0]).toMatchObject({
      name: "Office Chair",
      description: CHAIR_DESCRIPTION,
      category: "Furniture",
      listPrice: 8500,
    });
    expect(result.products[0]!.similarity).toBeGreaterThanOrEqual(SIMILARITY_THRESHOLD);
    expect(textOf(reply)).toContain("Office Chair");
  });

  it("abstains when nothing in the catalog is close enough", async () => {
    const reply = await callTool(asA, id(), "find_products", {
      query: "solar panel installation kit",
    });
    expect(reply.result?.isError).toBeFalsy();
    const result = structured<ProductResult>(reply);
    expect(result.abstained).toBe(true);
    expect(result.products).toEqual([]);
  });

  it("never returns another company's product", async () => {
    const query = "keeps vaccines cold in a clinic";

    const asAWithout = await callTool(asA, id(), "find_products", { query });
    expect(asAWithout.result?.isError).toBeFalsy();
    const result = structured<ProductResult>(asAWithout);
    expect(result.abstained).toBe(true);
    expect(result.products).toEqual([]);
    expect(JSON.stringify(asAWithout)).not.toContain("Vaccine");

    const asBWith = await callTool(asB, id(), "find_products", { query });
    expect(asBWith.result?.isError).toBeFalsy();
    const found = structured<ProductResult>(asBWith);
    expect(found.abstained).toBe(false);
    expect(found.products[0]?.name).toBe("Vaccine Fridge");
  });
});

describe("add_policy_document lets an admin load a document", () => {
  const shippingV1 = [
    "1. Orders are dispatched within 2 business days.",
    "2. Express delivery arrives the next morning.",
  ].join("\n");

  const shippingV2 = [
    "1. Orders are dispatched within 5 business days.",
    "2. Bulky items may need an extra day.",
    "3. We do not ship on public holidays.",
  ].join("\n");

  it("splits a document into one passage per rule and makes it searchable", async () => {
    const added = await callTool(asA, id(), "add_policy_document", {
      documentId: "shipping",
      title: "Shipping Policy",
      content: shippingV1,
    });
    expect(added.result?.isError).toBeFalsy();
    expect(added.result?.structuredContent).toMatchObject({
      documentId: "shipping",
      title: "Shipping Policy",
      version: 1,
      passages: 2,
    });

    const found = await callTool(asA, id(), "search_sales_policy", {
      question: "how fast does express delivery arrive",
    });
    expect(found.result?.isError).toBeFalsy();
    const result = structured<PolicyResult>(found);
    expect(result.abstained).toBe(false);
    expect(result.passages[0]?.documentId).toBe("shipping");
    expect(result.passages[0]?.title).toBe("Shipping Policy");
    expect(result.passages[0]?.line).toBe(2);
    expect(result.passages[0]?.content).toContain("next morning");

    const lines = await inTenant(ORG_A, async () => {
      const rows = await owner.query<{ line: number }>(
        `SELECT line FROM policy_passages
         WHERE org_id = $1 AND document_id = 'shipping' ORDER BY line`,
        [ORG_A],
      );
      return rows.rows.map((row) => row.line);
    });
    expect(lines).toEqual([1, 2]);
  });

  it("replaces the previous version of the document, old passages included", async () => {
    const replaced = await callTool(asA, id(), "add_policy_document", {
      documentId: "shipping",
      title: "Shipping Policy",
      content: shippingV2,
    });
    expect(replaced.result?.isError).toBeFalsy();
    expect(replaced.result?.structuredContent).toMatchObject({
      documentId: "shipping",
      version: 2,
      passages: 3,
    });

    const oldRule = await callTool(asA, id(), "search_sales_policy", {
      question: "how fast does express delivery arrive",
    });
    expect(oldRule.result?.isError).toBeFalsy();
    expect(JSON.stringify(oldRule)).not.toContain("next morning");

    const newRule = await callTool(asA, id(), "search_sales_policy", {
      question: "how many business days to dispatch an order",
    });
    const result = structured<PolicyResult>(newRule);
    expect(result.abstained).toBe(false);
    expect(result.passages[0]?.documentId).toBe("shipping");
    expect(result.passages[0]?.line).toBe(1);
    expect(result.passages[0]?.content).toContain("5 business days");

    const stored = await inTenant(ORG_A, async () => {
      const row = await owner.query<{ version: number; passages: number }>(
        `SELECT d.version,
                (SELECT count(*)::int FROM policy_passages p
                 WHERE p.org_id = d.org_id AND p.document_id = d.document_id) AS passages
         FROM policy_documents d
         WHERE d.org_id = $1 AND d.document_id = 'shipping'`,
        [ORG_A],
      );
      return row.rows[0];
    });
    expect(stored).toEqual({ version: 2, passages: 3 });
  });

  it("refuses a member with a clear message and changes nothing", async () => {
    const refused = await callTool(asMemberA, id(), "add_policy_document", {
      documentId: "member-doc",
      title: "Member Doc",
      content: "1. A member may not add this rule.",
    });
    expect(refused.result?.isError).toBe(true);
    expect(textOf(refused)).toContain("Only a company admin");

    const stored = await inTenant(ORG_A, async () => {
      const rows = await owner.query(
        "SELECT 1 FROM policy_documents WHERE org_id = $1 AND document_id = 'member-doc'",
        [ORG_A],
      );
      return rows.rows.length;
    });
    expect(stored).toBe(0);
  });

  it("refuses a document that is too large with a clear message", async () => {
    const tooLong = await callTool(asA, id(), "add_policy_document", {
      documentId: "huge",
      title: "Huge Policy",
      content: `1. ${"a".repeat(20_000)}`,
    });
    expect(tooLong.result?.isError).toBe(true);
    expect(textOf(tooLong)).toContain("limit is 20000");

    const tooManyRules = Array.from(
      { length: 61 },
      (_, index) => `${index + 1}. Rule number ${index + 1}.`,
    ).join("\n");
    const tooMany = await callTool(asA, id(), "add_policy_document", {
      documentId: "many",
      title: "Many Rules",
      content: tooManyRules,
    });
    expect(tooMany.result?.isError).toBe(true);
    expect(textOf(tooMany)).toContain("limit is 60");
  });

  it("refuses duplicate rule numbers and documents with no rules", async () => {
    const duplicate = await callTool(asA, id(), "add_policy_document", {
      documentId: "duplicate",
      title: "Duplicate Rules",
      content: "1. First rule.\n1. Second rule with the same number.",
    });
    expect(duplicate.result?.isError).toBe(true);
    expect(textOf(duplicate)).toContain("appears more than once");

    const empty = await callTool(asA, id(), "add_policy_document", {
      documentId: "empty",
      title: "Empty Policy",
      content: "   \n   ",
    });
    expect(empty.result?.isError).toBe(true);
    expect(textOf(empty)).toContain("no rules");
  });
});

describe("tool annotations describe what each tool can do", () => {
  it("marks the search tools read-only and the document tool as a destructive write", async () => {
    const reply = await rpc(asA, id(), "tools/list");
    const tools = (reply.result?.tools ?? []) as Array<{
      name: string;
      annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    }>;
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations]));

    expect(byName.search_sales_policy).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(byName.find_products).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(byName.add_policy_document).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
  });
});

describe("splitPolicyRules (unit)", () => {
  it("makes one passage per non-empty line, keeping the rule number", () => {
    expect(splitPolicyRules("3) Third rule.\r\n\n4. Fourth rule.\n")).toEqual([
      { line: 3, text: "Third rule." },
      { line: 4, text: "Fourth rule." },
    ]);
  });

  it("numbers unnumbered lines 1, 2, 3 in order", () => {
    expect(splitPolicyRules("First rule.\nSecond rule.")).toEqual([
      { line: 1, text: "First rule." },
      { line: 2, text: "Second rule." },
    ]);
  });

  it("refuses an empty document", () => {
    expect(() => splitPolicyRules("  \n\t\n")).toThrow(/no rules/);
  });

  it("refuses a rule longer than 2,000 characters", () => {
    expect(() => splitPolicyRules(`1. ${"x".repeat(2001)}`)).toThrow(/at most 2000/);
  });

  it("refuses rule numbers out of range", () => {
    expect(() => splitPolicyRules("1001. Too high.")).toThrow(/between 1 and 1000/);
  });
});

describe("vector helpers (unit)", () => {
  it("makes one 1,024-number vector per text, the same every time", async () => {
    const first = await testEmbedder(["discount on a first order", "returns policy"]);
    const second = await testEmbedder(["discount on a first order", "returns policy"]);
    expect(first).toEqual(second);
    expect(first).toHaveLength(2);
    for (const vector of first) {
      expect(vector).toHaveLength(EMBEDDING_DIMENSIONS);
      const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
      expect(norm).toBeCloseTo(1, 6);
    }
  });

  it("fails loudly when a model returns the wrong count or the wrong length", () => {
    expect(() => assertVectors([[1, 2, 3]], 1)).toThrow(EmbeddingError);
    expect(() => assertVectors([], 1)).toThrow(EmbeddingError);
    expect(() =>
      assertVectors([new Array<number>(EMBEDDING_DIMENSIONS).fill(Number.NaN)], 1),
    ).toThrow(EmbeddingError);
    expect(assertVectors([new Array<number>(EMBEDDING_DIMENSIONS).fill(0.5)], 1)).toHaveLength(1);
  });

  it("formats a vector for pgvector's text input", () => {
    expect(toVectorLiteral([0.5, -1, 2])).toBe("[0.5,-1,2]");
  });
});
