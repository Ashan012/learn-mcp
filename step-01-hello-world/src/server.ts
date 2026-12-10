import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * Builds a fresh MCP server for one request.
 *
 * createMcpHandler calls this on every request, so nothing registered here
 * can leak between callers. Never hoist the server above this function.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "0.1.0",
  });

  server.registerTool(
    "greet",
    {
      title: "Greet someone by name",
      description:
        "Return a friendly greeting addressed to the given person. Use this when the user asks to be greeted or wants a hello message.",
      inputSchema: z.object({
        name: z
          .string()
          .min(1)
          .max(80)
          .describe("The name of the person to greet, for example 'Ashan'."),
      }),
      outputSchema: z.object({
        greeting: z.string().describe("The greeting, ready to show to the user."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Return the current time in a named time zone. Use this whenever the user asks what time it is, including in another city or country. Pass the IANA time zone name, for example 'Asia/Karachi' or 'America/New_York'.",
      inputSchema: z.object({
        timezone: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe(
            "IANA time zone name such as 'Asia/Karachi'. Defaults to UTC when omitted.",
          ),
      }),
      outputSchema: z.object({
        iso: z.string().describe("The current instant in UTC, as an ISO 8601 timestamp."),
        timezone: z.string().describe("The IANA time zone the time is shown in."),
        local: z.string().describe("The current time in that zone, in readable form."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ timezone }) => {
      const requested = timezone ?? "UTC";
      if (!isValidTimeZone(requested)) {
        // Recoverable: tell the model what to fix instead of throwing.
        return {
          content: [
            {
              type: "text",
              text: `Unknown time zone "${requested}". Use an IANA name such as "Asia/Karachi", or omit it for UTC.`,
            },
          ],
          isError: true,
        };
      }

      const now = new Date();
      const local = new Intl.DateTimeFormat("en-GB", {
        timeZone: requested,
        dateStyle: "full",
        timeStyle: "long",
      }).format(now);

      return {
        content: [{ type: "text", text: `It is ${local} (${requested}).` }],
        structuredContent: {
          iso: now.toISOString(),
          timezone: requested,
          local,
        },
      };
    },
  );

  return server;
}

function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone });
    return true;
  } catch {
    return false;
  }
}
