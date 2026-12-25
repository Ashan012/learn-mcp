import {
  McpServer,
  type AuthInfo,
} from "@modelcontextprotocol/server";
// Request-scoped Worker bindings. Never read `env` at module top level: there
// is no request then. Inside a tool handler it is the current request's env.
import { env } from "cloudflare:workers";
import { z } from "zod";
import { compareDesigns } from "./compare";
import { withNeon } from "./db";
import { QUESTIONS, questionNameSchema, type QuestionName } from "./questions";
import { describeSchema } from "./schema";
import { callerFrom, type Caller } from "./tenant";

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const rowSchema = z.record(z.string(), z.union([z.string(), z.number()]));

function formatRows(rows: Array<Record<string, string | number>>): string {
  if (rows.length === 0) return "No rows.";
  return rows
    .map((row) =>
      Object.entries(row)
        .map(([key, value]) => `${key}: ${value}`)
        .join(", "),
    )
    .join("\n");
}

function databaseError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [
      {
        type: "text" as const,
        text: `The sales database could not be reached: ${message}. Try again in a moment.`,
      },
    ],
    isError: true as const,
  };
}

type Denial = { ok: false; result: { content: { type: "text"; text: string }[]; isError: true } };

function deny(text: string): Denial {
  return { ok: false, result: { content: [{ type: "text", text }], isError: true } };
}

/**
 * Builds a fresh MCP server for one request.
 *
 * createMcpHandler calls this on every request, so nothing registered here
 * can leak between callers. Never hoist the server above this function.
 *
 * `authInfo` is the token the Worker already verified. Its `extra` holds the
 * token's claims, which name the user and the company the connection was made
 * for. Tool input never names either.
 */
export function createServer(authInfo?: AuthInfo): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-05",
    version: "0.1.0",
  });

  // A removed member can still hold a live token until it expires, so the
  // membership is checked per call, not once at sign-in.
  async function callerOrDeny(): Promise<{ ok: true; caller: Caller } | Denial> {
    const caller = await callerFrom(authInfo);
    if (!caller) {
      return deny(
        "This account is no longer a member of this company. Reconnect the connector or sign in again.",
      );
    }
    return { ok: true, caller };
  }

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in the signed-in user's company with their roles and email addresses. Only a company admin can call it.",
      outputSchema: z.object({
        members: z.array(
          z.object({
            userId: z.string(),
            name: z.string(),
            email: z.string(),
            role: z.string(),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const gate = await callerOrDeny();
      if (!gate.ok) return gate.result;

      if (gate.caller.role !== "admin") {
        return deny(
          "Only a company admin can list the company's members. Ask your admin.",
        ).result;
      }

      const rows = await env.AUTH_DB.prepare(
        `SELECT m.userId AS userId, m.role AS role, u.name AS name, u.email AS email
         FROM member m
         JOIN "user" u ON u.id = m.userId
         WHERE m.organizationId = ?
         ORDER BY u.email
         LIMIT 100`,
      )
        .bind(gate.caller.orgId)
        .all<{ userId: string; role: string; name: string; email: string }>();

      const members = rows.results;
      const text =
        members.length === 0
          ? "No members found."
          : members
              .map((member) => `- ${member.email} (${member.role}) ${member.name}`)
              .join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: { members },
      };
    },
  );

  server.registerTool(
    "invite_company_member",
    {
      title: "Invite a company member",
      description:
        "Invite a person to the signed-in user's company with the role admin or member. Only a company admin can call it. Returns an invite code that the invited person enters on the Choose a company page after signing in with the invited email.",
      inputSchema: z.object({
        email: z
          .string()
          .trim()
          .min(3)
          .max(254)
          .email()
          .describe("Email address of the person to invite."),
        role: z
          .enum(["admin", "member"])
          .default("member")
          .describe("The role they will have in the company. Defaults to member."),
      }),
      outputSchema: z.object({
        invitationId: z.string().describe("Share this as the invite code."),
        email: z.string(),
        role: z.string(),
        expiresAt: z.string().describe("When the invite code stops working, in ISO 8601."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email, role }) => {
      const gate = await callerOrDeny();
      if (!gate.ok) return gate.result;

      if (gate.caller.role !== "admin") {
        return deny(
          "Only a company admin can invite new members. Ask your admin.",
        ).result;
      }

      const invitedEmail = email.toLowerCase();
      const now = new Date();
      const expiresAt = new Date(now.getTime() + INVITE_TTL_MS).toISOString();
      const invitationId = crypto.randomUUID();

      await env.AUTH_DB.prepare(
        `INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId)
         VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
      )
        .bind(
          invitationId,
          gate.caller.orgId,
          invitedEmail,
          role,
          expiresAt,
          now.toISOString(),
          gate.caller.userId,
        )
        .run();

      return {
        content: [
          {
            type: "text",
            text: `Invited ${invitedEmail} as ${role}. Share this invite code: ${invitationId}. They sign in with that email and enter the code on the Choose a company page. The code expires ${expiresAt}.`,
          },
        ],
        structuredContent: { invitationId, email: invitedEmail, role, expiresAt },
      };
    },
  );

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales schema",
      description:
        "Return the sales database design: each table with its columns and types, primary key, unique constraints, foreign keys and check constraints. Read-only, with no sample rows. Use it when the user asks how sales data is modelled or why the design is normalized. It returns no customer or order data; use answer_business_question for numbers.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            name: z.string(),
            columns: z.array(
              z.object({ name: z.string(), type: z.string(), nullable: z.boolean() }),
            ),
            primaryKey: z.array(z.string()),
            unique: z.array(z.array(z.string())),
            foreignKeys: z.array(
              z.object({
                columns: z.array(z.string()),
                referencesTable: z.string(),
                referencesColumns: z.array(z.string()),
              }),
            ),
            checks: z.array(z.string()),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const schema = await withNeon((client) => describeSchema(client));
        const text = schema.tables
          .map((table) => {
            const columns = table.columns
              .map((column) => `${column.name} ${column.type}${column.nullable ? "" : " NOT NULL"}`)
              .join(", ");
            const foreignKeys = table.foreignKeys
              .map(
                (fk) =>
                  `(${fk.columns.join(", ")}) -> ${fk.referencesTable}(${fk.referencesColumns.join(", ")})`,
              )
              .join("; ");
            return [
              `${table.name}: ${columns}`,
              `  primary key: ${table.primaryKey.join(", ")}`,
              ...(foreignKeys ? [`  foreign keys: ${foreignKeys}`] : []),
            ].join("\n");
          })
          .join("\n\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: schema,
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  const questionCatalogue = Object.entries(QUESTIONS)
    .map(([name, def]) => `- ${name}: ${def.description}`)
    .join("\n");

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a business question",
      description:
        `Answer one of ten named sales questions for the signed-in user's company using fixed, reviewed SQL. It never accepts SQL from you: pick the closest question name.\n${questionCatalogue}\nFor ranked questions, limit sets how many rows come back. Use describe_schema when the user asks how the data is designed, and compare_designs to show why the old spreadsheet design caused anomalies.`,
      inputSchema: z.object({
        question: questionNameSchema.describe(
          "Which named business question to answer. Choose the closest name to what the user asked.",
        ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(5)
          .describe(
            "How many rows to return for ranked questions (1 to 25, default 5). Ignored by questions that return every group.",
          ),
      }),
      outputSchema: z.object({
        question: z.string().describe("The named question that was answered."),
        rows: z.array(rowSchema).describe("The answer rows, in the question's usual order."),
        summary: z.string().describe("A short human-readable summary of the rows."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, limit }) => {
      const gate = await callerOrDeny();
      if (!gate.ok) return gate.result;

      const def = QUESTIONS[question as QuestionName];
      try {
        const rows = await withNeon(async (client) => {
          const params = def.usesLimit
            ? [gate.caller.orgId, limit]
            : [gate.caller.orgId];
          const result = await client.query<Record<string, string | number>>(
            def.normalized,
            params,
          );
          return result.rows;
        });

        const summary = `${def.description} Shown for the signed-in user's company only (${rows.length} row(s)):\n${formatRows(rows)}`;

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: { question, rows, summary },
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat spreadsheet with the normalized design",
      description:
        "Run the same business question against the old flat spreadsheet (staging.flat_sales) and the normalized tables for the signed-in user's company, and report any difference in the answers plus the anomalies the flat design causes: repeating groups, repeated customer facts, conflicting cities, customers lost when their only order is deleted, and facts that cannot be inserted without an order. Read-only. Use it when the user asks why normalization matters or why the spreadsheet gave two different cities for one customer.",
      inputSchema: z.object({
        question: questionNameSchema.describe(
          "Which named business question to compare across both designs.",
        ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(5)
          .describe("How many rows to compare for ranked questions (1 to 25, default 5)."),
      }),
      outputSchema: z.object({
        question: z.string(),
        rowsMatch: z.boolean().describe("True when both designs return the same rows."),
        normalized: z.array(rowSchema).describe("Rows from the normalized tables."),
        flat: z.array(rowSchema).describe("Rows from staging.flat_sales."),
        differences: z.array(
          z.object({
            key: z.string(),
            field: z.string(),
            flat: z.union([z.string(), z.number()]).nullable(),
            normalized: z.union([z.string(), z.number()]).nullable(),
          }),
        ),
        anomalies: z.array(
          z.object({
            type: z.string(),
            description: z.string(),
            evidence: z.string(),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, limit }) => {
      const gate = await callerOrDeny();
      if (!gate.ok) return gate.result;

      try {
        const comparison = await withNeon((client) =>
          compareDesigns(client, gate.caller.orgId, question as QuestionName, limit),
        );

        const lines = [
          `Question: ${question}`,
          comparison.rowsMatch
            ? "Both designs return the same rows."
            : `The designs disagree in ${comparison.differences.length} place(s):`,
          ...comparison.differences.map(
            (d) => `- ${d.key} ${d.field}: flat ${d.flat ?? "missing"} vs normalized ${d.normalized ?? "missing"}`,
          ),
          "",
          "Anomalies in the flat design:",
          ...comparison.anomalies.map((a) => `- [${a.type}] ${a.description} (${a.evidence})`),
        ];

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: { ...comparison, question },
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  return server;
}
