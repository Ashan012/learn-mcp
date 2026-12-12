import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
  type ServerNotifier,
} from "@modelcontextprotocol/server";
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

// One page of resources is plenty for a menu a person reads by eye, and it
// keeps resources/list inside a model's context.
const MAX_RESOURCES = 100;

const resourceUri = (id: string) => `note://${id}`;

function previewOf(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= 80 ? oneLine : `${oneLine.slice(0, 77)}...`;
}

/**
 * Builds a fresh MCP server for one request.
 *
 * createMcpHandler calls this on every request, so nothing registered here
 * can leak between callers. Never hoist the server above this function.
 *
 * `notify` publishes change notifications on the handler's event bus, which
 * is the only path that reaches clients holding a subscriptions/listen
 * stream open on this Worker.
 */
export function createServer(notify: ServerNotifier): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-03",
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
        // Optional, not `z.string().nullable()`: Zod writes nullable as
        // `type: ["string", "null"]`, which some clients' schema dialects
        // reject, and the MCP spec's own paginated result makes this field
        // optional. Omit it on the last page.
        nextCursor: z
          .string()
          .optional()
          .describe(
            "Pass this back to continue listing. Omitted when there are no more notes.",
          ),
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

      const nextCursor = page.list_complete ? undefined : page.cursor;

      return {
        content: [{ type: "text", text }],
        structuredContent: nextCursor ? { notes, nextCursor } : { notes },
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

      // A client showing a resource list would otherwise keep the old one
      // until the connector is reconnected. This reaches only clients with a
      // subscriptions/listen stream open on this same Worker instance.
      notify.resourcesChanged();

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
      notify.resourcesChanged();

      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { id, deleted: true },
      };
    },
  );

  // The same notes, reachable the way a person attaches them: the app or user
  // picks a resource, never the model. The template covers every note, and
  // `list` supplies the menu, so resources/list enumerates one entry per note.
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const page = await env.NOTES.list({ prefix: NOTE_PREFIX, limit: MAX_RESOURCES });

        const resources = page.keys
          .map((key) => {
            const meta = (key.metadata ?? {}) as Partial<NoteMeta>;
            const id = key.name.slice(NOTE_PREFIX.length);
            return {
              uri: resourceUri(id),
              name: id,
              title: meta.preview ?? id,
              description: `Note created ${meta.createdAt ?? "unknown"}.`,
              mimeType: "text/plain",
              createdAt: meta.createdAt ?? "",
            };
          })
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .map(({ createdAt: _createdAt, ...resource }) => resource);

        return { resources };
      },
    }),
    {
      title: "Account note",
      description: "One account note as plain text, by ID.",
      mimeType: "text/plain",
      // Notes change while a client may still hold the list, so allow only a
      // short cache. The list-changed notification above is what makes it
      // prompt; the TTL is the backstop for clients that ignore notifications.
      cacheHint: { ttlMs: 30_000, cacheScope: "private" },
    },
    async (uri, variables) => {
      const id = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      const parsed = noteSchema.safeParse(await env.NOTES.get(noteKey(id), "json"));

      if (!parsed.success) {
        // A URI is an address, not a permission: a missing note and one the
        // caller may not see get the same answer. Step 4 adds the check.
        throw new ResourceNotFoundError(uri.href, `No note with ID "${id}".`);
      }

      return { contents: [{ uri: uri.href, text: parsed.data.text, mimeType: "text/plain" }] };
    },
  );

  // Prompts are picked by the person, not the model. They are still in the
  // spec but rarely used; step 10 ships reusable procedures as skills instead.
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize my notes",
      description:
        "Summarize this week's account notes, optionally only those about one tag or topic.",
      argsSchema: z.object({
        tag: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe(
            "Only summarize notes about this tag or topic. Leave empty to cover every note.",
          ),
      }),
    },
    ({ tag }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              tag ? `Summarize the account notes about "${tag}".` : "Summarize this week's account notes.",
              "",
              "Use list_notes to see what exists, then get_note for the full text of each note you include (or read the note:// resources if your client attaches them).",
              "Group related notes, keep each summary short, and keep the date and the customer's name.",
              "If there are no notes, or none about that tag, say so plainly instead of inventing any.",
            ].join("\n"),
          },
        },
      ],
    }),
  );

  return server;
}
