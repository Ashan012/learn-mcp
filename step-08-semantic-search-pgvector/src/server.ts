import {
  McpServer,
  type AuthInfo,
} from "@modelcontextprotocol/server";
// Request-scoped Worker bindings. Never read `env` at module top level: there
// is no request then. Inside a tool handler it is the current request's env.
import { env } from "cloudflare:workers";
import { z } from "zod";
import { listMemberships } from "./company";
import { compareDesigns } from "./compare";
import { errorCode, forTenant } from "./db";
import { QUESTIONS, questionNameSchema, type QuestionName } from "./questions";
import {
  createOrder,
  decodeOrderCursor,
  listOrders,
  OrderInputError,
  salesSummary,
  type OrderCursor,
} from "./sales";
import { describeSchema } from "./schema";
import { embedTexts } from "./embed";
import {
  addPolicyDocument,
  findProducts,
  PolicyInputError,
  searchSalesPolicy,
} from "./retrieval";
import { readSettings, writeSettings } from "./settings";
import { EmbeddingError } from "./vectors";
import { callerFrom, type TenantContext } from "./tenant";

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

/**
 * Turns any database failure into a safe tool reply (book lesson 19.10): the
 * model gets a short, generic message, and the log gets only the Postgres
 * error code. Error messages and details can repeat row values (a duplicate
 * key error, for example, names the values that clashed), so neither is ever
 * returned or logged.
 */
export function databaseError(error: unknown) {
  console.error(`Sales database error (code ${errorCode(error)})`);
  return {
    content: [
      {
        type: "text" as const,
        text: "The sales database could not complete this request. Try again in a moment.",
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
    name: "learn-mcp-step-08",
    version: "0.1.0",
  });

  // A removed member can still hold a live token until it expires, so the
  // membership is checked per call, not once at sign-in.
  async function callerOrDeny(): Promise<{ ok: true; caller: TenantContext } | Denial> {
    const caller = await callerFrom(authInfo);
    if (!caller) {
      return deny(
        "This account is no longer a member of this company. Reconnect the connector or sign in again.",
      );
    }
    return { ok: true, caller };
  }

  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List the companies the signed-in user belongs to, with their role in each and which one this connection is for. A connection speaks for one company: to work in another company, reconnect the connector and pick that company. There is no tool that switches the company in the middle of a conversation.",
      outputSchema: z.object({
        currentCompanyId: z.string(),
        companies: z.array(
          z.object({
            companyId: z.string(),
            name: z.string(),
            role: z.string(),
            current: z.boolean(),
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

      const memberships = await listMemberships(env.AUTH_DB, gate.caller.userId);
      const companies = memberships.map((membership) => ({
        companyId: membership.organizationId,
        name: membership.name,
        role: membership.role,
        current: membership.organizationId === gate.caller.orgId,
      }));

      const lines = [
        `This connection is for: ${companies.find((c) => c.current)?.name ?? gate.caller.orgId} (${gate.caller.role}).`,
        "Your companies:",
        ...companies.map(
          (company) =>
            `- ${company.name} (${company.role})${company.current ? " [current]" : ""}`,
        ),
        companies.length > 1
          ? "To work in another company, reconnect the connector and choose that company when asked."
          : "To join another company, ask its admin for an invite code.",
      ];

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: { currentCompanyId: gate.caller.orgId, companies },
      };
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Return the signed-in user's company settings: its currency, the month its fiscal year starts (1 to 12) and its sales threshold. Any member can read them.",
      outputSchema: z.object({
        currency: z.string().describe("Three-letter currency code, such as PKR or USD."),
        fiscalYearStartMonth: z
          .number()
          .int()
          .min(1)
          .max(12)
          .describe("Month the company's fiscal year starts, 1 (January) to 12 (December)."),
        salesThreshold: z.number().describe("The company's sales threshold amount."),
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

      try {
        const settings = await readSettings(gate.caller);
        const text = `Company settings: currency ${settings.currency}, fiscal year starts in month ${settings.fiscalYearStartMonth}, sales threshold ${settings.salesThreshold}.`;
        return { content: [{ type: "text", text }], structuredContent: settings };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Change the signed-in user's company settings. Only a company admin can call it. Send only the fields to change; the others keep their current values. The change is saved in the company's database and the settings cache is cleared.",
      inputSchema: z.object({
        currency: z
          .string()
          .trim()
          .toUpperCase()
          .regex(/^[A-Z]{3}$/)
          .optional()
          .describe("Three-letter currency code, such as USD."),
        fiscalYearStartMonth: z
          .number()
          .int()
          .min(1)
          .max(12)
          .optional()
          .describe("Month the fiscal year starts, 1 (January) to 12 (December)."),
        salesThreshold: z
          .number()
          .min(0)
          .max(1_000_000_000_000)
          .optional()
          .describe("Sales threshold amount, 0 or more."),
      }),
      outputSchema: z.object({
        currency: z.string(),
        fiscalYearStartMonth: z.number().int(),
        salesThreshold: z.number(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ currency, fiscalYearStartMonth, salesThreshold }) => {
      const gate = await callerOrDeny();
      if (!gate.ok) return gate.result;

      if (gate.caller.role !== "admin") {
        return deny(
          "Only a company admin can change company settings. Ask your admin to change them.",
        ).result;
      }

      if (
        currency === undefined &&
        fiscalYearStartMonth === undefined &&
        salesThreshold === undefined
      ) {
        return deny(
          "Give at least one setting to change: currency, fiscalYearStartMonth or salesThreshold.",
        ).result;
      }

      try {
        const settings = await writeSettings(gate.caller, {
          ...(currency !== undefined ? { currency } : {}),
          ...(fiscalYearStartMonth !== undefined ? { fiscalYearStartMonth } : {}),
          ...(salesThreshold !== undefined ? { salesThreshold } : {}),
        });
        const text = `Company settings updated: currency ${settings.currency}, fiscal year starts in month ${settings.fiscalYearStartMonth}, sales threshold ${settings.salesThreshold}.`;
        return { content: [{ type: "text", text }], structuredContent: settings };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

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
    "invite_member",
    {
      title: "Invite a company member",
      description:
        "Invite a person to the signed-in user's company with the role admin or member. Only a company admin can call it. Returns an invite code that the invited person enters on the Choose a company page after signing in with the invited email. The server sends no email, so the code is shared by hand.",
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
    "remove_member",
    {
      title: "Remove a company member",
      description:
        "Remove a person from the signed-in user's company by their email address. Only a company admin can call it. The removed person loses access on their very next tool call, even if their token has not expired yet. An admin cannot remove themselves or the company's last admin.",
      inputSchema: z.object({
        email: z
          .string()
          .trim()
          .min(3)
          .max(254)
          .email()
          .describe("Email address of the member to remove."),
      }),
      outputSchema: z.object({
        removed: z.boolean(),
        userId: z.string(),
        email: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ email }) => {
      const gate = await callerOrDeny();
      if (!gate.ok) return gate.result;

      if (gate.caller.role !== "admin") {
        return deny(
          "Only a company admin can remove members. Ask your admin.",
        ).result;
      }

      const targetEmail = email.toLowerCase();
      const target = await env.AUTH_DB.prepare(
        `SELECT m.userId AS userId, m.role AS role
         FROM member m
         JOIN "user" u ON u.id = m.userId
         WHERE m.organizationId = ? AND lower(u.email) = ?
         LIMIT 1`,
      )
        .bind(gate.caller.orgId, targetEmail)
        .first<{ userId: string; role: string }>();

      if (!target) {
        return deny(
          `No member with the email ${targetEmail} is in this company. Check the email with list_company_members.`,
        ).result;
      }

      if (target.userId === gate.caller.userId) {
        return deny(
          "You cannot remove yourself. Ask another company admin to remove you.",
        ).result;
      }

      if (target.role === "admin") {
        const admins = await env.AUTH_DB.prepare(
          "SELECT count(*) AS count FROM member WHERE organizationId = ? AND role = 'admin'",
        )
          .bind(gate.caller.orgId)
          .first<{ count: number }>();
        if ((admins?.count ?? 0) <= 1) {
          return deny(
            "This is the company's last admin, so they cannot be removed. Make another member an admin first.",
          ).result;
        }
      }

      await env.AUTH_DB.prepare(
        "DELETE FROM member WHERE organizationId = ? AND userId = ?",
      )
        .bind(gate.caller.orgId, target.userId)
        .run();

      return {
        content: [
          {
            type: "text",
            text: `Removed ${targetEmail} from this company. They lose access on their next call.`,
          },
        ],
        structuredContent: { removed: true, userId: target.userId, email: targetEmail },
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
      const gate = await callerOrDeny();
      if (!gate.ok) return gate.result;

      try {
        const schema = await forTenant(gate.caller, (client) => describeSchema(client));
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
        const rows = await forTenant(gate.caller, async (client) => {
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
    "list_orders",
    {
      title: "List orders",
      description:
        "List the signed-in user's company orders, newest first, one row per order with a short summary (customer, item count, units and total). Filter by order date range, customer (name or email, partial match) or product (partial match). Returns one page at a time: when hasMore is true, call again with nextCursor as cursor to get the next page. Use this instead of asking for every order at once; for totals use get_sales_summary.",
      inputSchema: z.object({
        from: z.iso
          .date()
          .optional()
          .describe("Start of the order date range, inclusive, as YYYY-MM-DD."),
        to: z.iso
          .date()
          .optional()
          .describe("End of the order date range, inclusive, as YYYY-MM-DD."),
        customer: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .optional()
          .describe("Customer name or email to filter by, partial and case-insensitive."),
        product: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .optional()
          .describe(
            "Product name to filter by, partial and case-insensitive. Returns only orders that include a matching product.",
          ),
        cursor: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe("Opaque cursor from a previous list_orders reply. Omit it for the first page."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe("How many orders to return per page (1 to 50, default 20)."),
      }),
      outputSchema: z.object({
        orders: z.array(
          z.object({
            order_id: z.number(),
            order_date: z.string().describe("Order date as YYYY-MM-DD."),
            customer: z.string(),
            customer_email: z.string(),
            items: z.number().describe("Number of different products on the order."),
            units: z.number().describe("Total quantity of units on the order."),
            total: z.number().describe("Order value: sum of quantity times unit price."),
          }),
        ),
        nextCursor: z
          .string()
          .nullable()
          .describe("Pass this as cursor to get the next page, or null when this is the last page."),
        hasMore: z.boolean().describe("True when older orders exist after this page."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ from, to, customer, product, cursor, limit }) => {
      const gate = await callerOrDeny();
      if (!gate.ok) return gate.result;

      if (from && to && from > to) {
        return deny(
          `The start date (${from}) is after the end date (${to}). Swap the dates or fix them and try again.`,
        ).result;
      }

      let decoded: OrderCursor | undefined;
      if (cursor) {
        const parsed = decodeOrderCursor(cursor);
        if (!parsed) {
          return deny(
            "That cursor is not valid. Call list_orders without a cursor to start again from the first page.",
          ).result;
        }
        decoded = parsed;
      }

      try {
        const page = await forTenant(gate.caller, (client) =>
          listOrders(client, gate.caller.orgId, {
            from,
            to,
            customer,
            product,
            cursor: decoded,
            limit,
          }),
        );

        const lines =
          page.orders.length === 0
            ? ["No orders match these filters."]
            : [
                `${page.orders.length} order(s), newest first:`,
                ...page.orders.map(
                  (order) =>
                    `- #${order.order_id} ${order.order_date} ${order.customer} <${order.customer_email}>: ${order.items} item(s), ${order.units} unit(s), total ${order.total}`,
                ),
                page.hasMore
                  ? `More orders exist. Pass cursor "${page.nextCursor}" to get the next page.`
                  : "That is the last page.",
              ];

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: page,
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Get a sales summary",
      description:
        "Return sales totals for the signed-in user's company grouped by month, product or customer. Month totals cover every month of the year, oldest first. Product totals are ranked by revenue with units sold, and customer totals by revenue with order counts; limit sets how many rows come back for those two. The numbers match answer_business_question because both use the same reviewed queries. Read-only summary, not a list of orders.",
      inputSchema: z.object({
        groupBy: z
          .enum(["month", "product", "customer"])
          .describe("What to total by: each month, each product or each customer."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(10)
          .describe(
            "How many rows to return for product and customer summaries (1 to 25, default 10). Ignored for month, which returns every month.",
          ),
      }),
      outputSchema: z.object({
        groupBy: z.enum(["month", "product", "customer"]),
        rows: z.array(rowSchema).describe("The summary rows, highest revenue first except month."),
        summary: z.string().describe("A short human-readable summary of the rows."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ groupBy, limit }) => {
      const gate = await callerOrDeny();
      if (!gate.ok) return gate.result;

      try {
        const rows = await forTenant(gate.caller, (client) =>
          salesSummary(client, gate.caller.orgId, groupBy, limit),
        );
        const summary = `Sales totals by ${groupBy} for the signed-in user's company (${rows.length} row(s)):\n${formatRows(rows)}`;

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: { groupBy, rows, summary },
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Record a new sales order for the signed-in user's company. Saves the order and all of its lines together: if anything is wrong, nothing is saved. The order number is assigned automatically, and each line's unit price is copied from the product's current list price at the time of sale. This writes a real row every time it is called, so a retry creates a second order; confirm the customer and products with the user first. Use get_sales_summary to find valid product names and list_orders to find customer emails.",
      inputSchema: z.object({
        orderDate: z.iso
          .date()
          .describe("Order date as YYYY-MM-DD. Use the date the user asked for."),
        customerEmail: z
          .string()
          .trim()
          .min(3)
          .max(254)
          .email()
          .describe("Email address of an existing customer of this company."),
        items: z
          .array(
            z.object({
              productName: z
                .string()
                .trim()
                .min(1)
                .max(200)
                .describe("Name of an existing product of this company, as returned by get_sales_summary."),
              quantity: z
                .number()
                .int()
                .min(1)
                .max(10000)
                .describe("Number of units ordered, a whole number from 1 to 10000."),
            }),
          )
          .min(1)
          .max(50)
          .describe("Order lines: at least one, at most 50, each product listed once."),
      }),
      outputSchema: z.object({
        orderId: z.number().describe("The new order's number."),
        orderDate: z.string().describe("Order date as YYYY-MM-DD."),
        customer: z.object({
          customerId: z.number(),
          name: z.string(),
          email: z.string(),
        }),
        items: z.array(
          z.object({
            productId: z.number(),
            product: z.string(),
            quantity: z.number(),
            unitPrice: z.number().describe("Price copied from the product's list price."),
            lineTotal: z.number().describe("quantity times unitPrice."),
          }),
        ),
        total: z.number().describe("Sum of all line totals."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ orderDate, customerEmail, items }) => {
      const gate = await callerOrDeny();
      if (!gate.ok) return gate.result;

      const seen = new Set<string>();
      for (const item of items) {
        const key = item.productName.toLowerCase();
        if (seen.has(key)) {
          return deny(
            `Product "${item.productName}" is listed more than once. Combine the quantities into one line and try again.`,
          ).result;
        }
        seen.add(key);
      }

      try {
        const order = await forTenant(gate.caller, (client) =>
          createOrder(client, gate.caller.orgId, { orderDate, customerEmail, items }),
        );

        const lines = [
          `Created order #${order.orderId} for ${order.customer.name} <${order.customer.email}> on ${order.orderDate}:`,
          ...order.items.map(
            (item) =>
              `- ${item.quantity} x ${item.product} @ ${item.unitPrice} = ${item.lineTotal}`,
          ),
          `Total: ${order.total}`,
        ];

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: order,
        };
      } catch (error) {
        if (error instanceof OrderInputError) {
          return deny(error.message).result;
        }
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
        const comparison = await forTenant(gate.caller, (client) =>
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

  server.registerTool(
    "search_sales_policy",
    {
      title: "Search sales policies by meaning",
      description:
        "Search the signed-in company's sales policy documents (discounts, returns, credit terms) by meaning, not only by exact words. Returns up to three passages, each with the document title, line number, the rule text and a similarity score. Cite the document title and line number whenever you use a passage. If the reply has abstained: true, the policies do not cover the question: tell the user plainly that the policies don't cover it and suggest asking their manager. Do not guess, and do not call again with other words hoping for an answer. Read-only.",
      inputSchema: z.object({
        question: z
          .string()
          .trim()
          .min(2)
          .max(500)
          .describe("The user's question about company policy, in their own words."),
      }),
      outputSchema: z.object({
        abstained: z
          .boolean()
          .describe("True when no passage is close enough; the policies do not cover the question."),
        passages: z.array(
          z.object({
            documentId: z.string().describe("Short id of the source document."),
            title: z.string().describe("Title of the source document, for the citation."),
            line: z.number().int().describe("Line (rule) number inside the document."),
            content: z.string().describe("The rule text."),
            similarity: z.number().describe("Similarity to the question, 0 to 1; higher is closer."),
          }),
        ),
        message: z.string().describe("What to tell the user to do with this result."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question }) => {
      const gate = await callerOrDeny();
      if (!gate.ok) return gate.result;

      try {
        const result = await forTenant(gate.caller, (client) =>
          searchSalesPolicy(client, gate.caller.orgId, question, embedTexts),
        );
        const text = result.abstained
          ? result.message
          : [
              result.message,
              ...result.passages.map(
                (passage) =>
                  `- ${passage.title}, line ${passage.line} [similarity ${passage.similarity}]: ${passage.content}`,
              ),
            ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: result,
        };
      } catch (error) {
        if (error instanceof EmbeddingError) {
          return deny(
            "The search embedding service returned an unexpected result. Try again in a moment.",
          ).result;
        }
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "find_products",
    {
      title: "Find products by meaning",
      description:
        "Find the signed-in company's products whose descriptions are closest in meaning to a search, such as 'something comfortable for typing all day' or 'a board for writing in meetings'. Each result carries the product name, description, category, list price and similarity score. If the reply has abstained: true, nothing in the catalog matches closely: say so instead of suggesting a product. Read-only.",
      inputSchema: z.object({
        query: z
          .string()
          .trim()
          .min(2)
          .max(300)
          .describe("What the user is looking for, in their own words, by meaning."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(10)
          .default(5)
          .describe("How many matching products to return (1 to 10, default 5)."),
      }),
      outputSchema: z.object({
        abstained: z
          .boolean()
          .describe("True when no product description is close enough to the search."),
        products: z.array(
          z.object({
            productId: z.number().int(),
            name: z.string(),
            description: z.string(),
            category: z.string(),
            listPrice: z.number().describe("The product's current list price."),
            similarity: z.number().describe("Similarity to the search, 0 to 1; higher is closer."),
          }),
        ),
        message: z.string().describe("What to tell the user to do with this result."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query, limit }) => {
      const gate = await callerOrDeny();
      if (!gate.ok) return gate.result;

      try {
        const result = await forTenant(gate.caller, (client) =>
          findProducts(client, gate.caller.orgId, query, embedTexts, limit),
        );
        const text = result.abstained
          ? result.message
          : [
              result.message,
              ...result.products.map(
                (product) =>
                  `- ${product.name} (${product.category}, list price ${product.listPrice}) [similarity ${product.similarity}]: ${product.description}`,
              ),
            ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: result,
        };
      } catch (error) {
        if (error instanceof EmbeddingError) {
          return deny(
            "The search embedding service returned an unexpected result. Try again in a moment.",
          ).result;
        }
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document",
      description:
        "Add a policy document to the signed-in company, or replace that document's previous version. Only a company admin can call it. The content is split into one passage per numbered rule (one rule per line), each passage is embedded, and the document's old passages are replaced in one transaction. Adding the same documentId again creates a new version. Returns a clear error for members and for documents that are too large.",
      inputSchema: z.object({
        documentId: z
          .string()
          .trim()
          .toLowerCase()
          .regex(/^[a-z0-9][a-z0-9-]{0,63}$/)
          .describe(
            "Short lowercase id of the document, such as discounts or returns. Using an existing id replaces that document with a new version.",
          ),
        title: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .describe("Title used in citations, such as Discount Policy."),
        content: z
          .string()
          .min(1)
          .max(50_000)
          .describe(
            "The whole document, one numbered rule per line, such as '1. Unopened items may be returned within 30 days.' Each non-empty line becomes one passage.",
          ),
      }),
      outputSchema: z.object({
        documentId: z.string(),
        title: z.string(),
        version: z.number().int().describe("Version number of the saved document."),
        passages: z.number().int().describe("Number of passages stored."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ documentId, title, content }) => {
      const gate = await callerOrDeny();
      if (!gate.ok) return gate.result;

      if (gate.caller.role !== "admin") {
        return deny(
          "Only a company admin can add or replace policy documents. Ask your admin.",
        ).result;
      }

      try {
        const result = await forTenant(gate.caller, (client) =>
          addPolicyDocument(
            client,
            gate.caller.orgId,
            gate.caller.userId,
            { documentId, title, content },
            embedTexts,
          ),
        );
        return {
          content: [
            {
              type: "text",
              text: `Saved ${result.title} (${result.documentId}) as version ${result.version} with ${result.passages} passage(s).`,
            },
          ],
          structuredContent: result,
        };
      } catch (error) {
        if (error instanceof PolicyInputError) {
          return deny(error.message).result;
        }
        if (error instanceof EmbeddingError) {
          return deny(
            "The search embedding service returned an unexpected result. Try again in a moment.",
          ).result;
        }
        return databaseError(error);
      }
    },
  );

  return server;
}
