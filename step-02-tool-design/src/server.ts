import { McpServer } from "@modelcontextprotocol/server";
// Request-scoped Worker bindings. Never read `env` at module top level: there
// is no request then. Inside a tool handler it is the current request's env.
import { env } from "cloudflare:workers";
import { z } from "zod";

// Notes live in Workers KV, not in this module. Cloudflare runs many copies of
// a Worker and may answer the next call from any of them, so a Map kept here
// would be missing from the copy that serves the user's next request.
const NOTE_PREFIX = "note:";

type NoteMeta = { createdAt: string; preview: string };

const noteSchema = z.object({
  id: z.string(),
  text: z.string(),
  createdAt: z.string(),
});

const noteSummarySchema = z.object({
  id: z.string(),
  preview: z.string(),
  createdAt: z.string(),
});

const noteKey = (id: string) => `${NOTE_PREFIX}${id}`;

function previewOf(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= 80 ? oneLine : `${oneLine.slice(0, 77)}...`;
}

/**
 * Builds a fresh MCP server for one request.
 *
 * createMcpHandler calls this on every request, so nothing registered here
 * can leak between callers. Never hoist the server above this function.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-02",
    version: "0.1.0",
  });

  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List the account notes stored for sales reps, newest first, one page at a time. Each result is a summary (ID, short preview, date), NOT the full text. Use get_note to read a note in full. Pass nextCursor to fetch the following page.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe("How many notes to return. 1 to 50, default 20."),
        cursor: z
          .string()
          .max(512)
          .optional()
          .describe(
            "The nextCursor from a previous list_notes call, to fetch the next page. Omit for the first page.",
          ),
      }),
      outputSchema: z.object({
        notes: z.array(noteSummarySchema),
        nextCursor: z
          .string()
          .nullable()
          .describe("Pass this back to continue listing. Null means there are no more notes."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit, cursor }) => {
      const page = await env.NOTES.list({ prefix: NOTE_PREFIX, limit, cursor });

      const notes = page.keys
        .map((key) => {
          const meta = (key.metadata ?? {}) as Partial<NoteMeta>;
          return {
            id: key.name.slice(NOTE_PREFIX.length),
            preview: meta.preview ?? "",
            createdAt: meta.createdAt ?? "",
          };
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

      const text =
        notes.length === 0
          ? "No notes yet."
          : notes
              .map((note) => `- ${note.id} (${note.createdAt}): ${note.preview}`)
              .join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: {
          notes,
          nextCursor: page.list_complete ? null : (page.cursor ?? null),
        },
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get one note",
      description:
        "Return one note's full text by its ID. Use list_notes first to find the ID; this tool does not search by words.",
      inputSchema: z.object({
        id: z
          .string()
          .min(1)
          .max(64)
          .describe("The note's ID, as returned by list_notes or create_note."),
      }),
      outputSchema: noteSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const stored = await env.NOTES.get(noteKey(id), "json");
      const parsed = noteSchema.safeParse(stored);

      if (!parsed.success) {
        // Recoverable: say what is wrong and what to call instead.
        return {
          content: [
            {
              type: "text",
              text: `No note with ID "${id}". Use list_notes to find the right ID.`,
            },
          ],
          isError: true,
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `Note ${parsed.data.id} (created ${parsed.data.createdAt}):\n\n${parsed.data.text}`,
          },
        ],
        structuredContent: parsed.data,
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Save a new account note and return its ID. Each call creates a separate note, so never retry a create without checking list_notes first.",
      inputSchema: z.object({
        text: z
          .string()
          .min(1)
          .max(2000)
          .describe(
            "The note's full text, for example 'Called Ali at Karachi Foods, wants a price list on Friday.' 1 to 2000 characters.",
          ),
      }),
      outputSchema: z.object({
        id: z.string().describe("The new note's ID. Use it with get_note or delete_note."),
        createdAt: z.string().describe("When the note was saved, in ISO 8601."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ text }) => {
      const note = {
        id: crypto.randomUUID(),
        text,
        createdAt: new Date().toISOString(),
      };

      await env.NOTES.put(noteKey(note.id), JSON.stringify(note), {
        metadata: {
          createdAt: note.createdAt,
          preview: previewOf(note.text),
        } satisfies NoteMeta,
      });

      return {
        content: [{ type: "text", text: `Created note ${note.id}.` }],
        structuredContent: { id: note.id, createdAt: note.createdAt },
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently delete one note by its ID. This cannot be undone. Use list_notes to find the ID first.",
      inputSchema: z.object({
        id: z
          .string()
          .min(1)
          .max(64)
          .describe("The ID of the note to delete, as returned by list_notes."),
      }),
      outputSchema: z.object({
        id: z.string().describe("The deleted note's ID."),
        deleted: z.boolean().describe("True once the note is gone."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const key = noteKey(id);
      const existing = await env.NOTES.get(key);

      if (existing === null) {
        return {
          content: [
            {
              type: "text",
              text: `No note with ID "${id}", so nothing was deleted. Use list_notes to find the right ID.`,
            },
          ],
          isError: true,
        };
      }

      await env.NOTES.delete(key);

      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { id, deleted: true },
      };
    },
  );

  return server;
}
