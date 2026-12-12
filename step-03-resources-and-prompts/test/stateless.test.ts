import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

type ToolCallResult = {
  result?: {
    isError?: boolean;
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
  };
  error?: { code: number; message: string };
};

type NoteSummary = { id: string; preview: string; createdAt: string };

const MCP_ENDPOINT = "https://example.com/mcp";

/**
 * Sends one JSON-RPC tools/call to the Worker and returns the decoded reply.
 * The handler answers either as JSON or as a one-event SSE stream, depending
 * on what the client accepts, so both shapes are decoded here.
 */
async function callTool(
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  const response = await exports.default.fetch(MCP_ENDPOINT, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });

  expect(response.status).toBe(200);
  return parseJsonRpc(await response.text());
}

function parseJsonRpc(body: string): ToolCallResult {
  const trimmed = body.trim();

  if (trimmed.startsWith("{")) {
    return JSON.parse(trimmed) as ToolCallResult;
  }

  for (const line of trimmed.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice("data:".length).trim();
    if (data.startsWith("{")) {
      return JSON.parse(data) as ToolCallResult;
    }
  }

  throw new Error(`No JSON-RPC payload in response: ${trimmed.slice(0, 200)}`);
}

async function createNote(id: number, text: string): Promise<string> {
  const reply = await callTool(id, "create_note", { text });
  expect(reply.error).toBeUndefined();
  expect(reply.result?.isError).toBeFalsy();

  const noteId = reply.result?.structuredContent?.id;
  expect(typeof noteId).toBe("string");
  return noteId as string;
}

describe("notes tools", () => {
  it("creates a note and reads it back by ID", async () => {
    const text = "Called Ali at Karachi Foods, wants a price list on Friday.";
    const id = await createNote(1, text);

    const fetched = await callTool(2, "get_note", { id });

    expect(fetched.result?.isError).toBeFalsy();
    expect(fetched.result?.structuredContent).toMatchObject({ id, text });
  });

  it("lists short summaries newest first, without full text", async () => {
    const first = await createNote(3, "First note for the list test.");
    const second = await createNote(4, "Second note for the list test.");

    const reply = await callTool(5, "list_notes", { limit: 50 });
    const notes = reply.result?.structuredContent?.notes as NoteSummary[];

    expect(Array.isArray(notes)).toBe(true);
    const ids = notes.map((note) => note.id);
    expect(ids).toContain(first);
    expect(ids).toContain(second);

    // Checked on the timestamps rather than the positions, so two notes
    // created in the same millisecond cannot make this flaky.
    const times = notes.map((note) => note.createdAt);
    expect([...times].sort((a, b) => b.localeCompare(a))).toEqual(times);

    // A summary must carry no full text.
    for (const note of notes) {
      expect(Object.keys(note).sort()).toEqual(["createdAt", "id", "preview"]);
    }
  });

  it("omits nextCursor on the last page instead of returning null", async () => {
    await createNote(11, "Only note needed for the cursor test.");

    const reply = await callTool(12, "list_notes", { limit: 50 });

    expect(reply.result?.structuredContent).not.toHaveProperty("nextCursor");
  });

  it("deletes a note, and a second delete is a recoverable error", async () => {
    const id = await createNote(6, "Note that will be deleted.");

    const deleted = await callTool(7, "delete_note", { id });
    expect(deleted.result?.structuredContent).toEqual({ id, deleted: true });

    const again = await callTool(8, "delete_note", { id });
    expect(again.result?.isError).toBe(true);
    expect(again.result?.content?.[0]?.text).toContain("nothing was deleted");

    const fetched = await callTool(9, "get_note", { id });
    expect(fetched.result?.isError).toBe(true);
  });

  it("answers an unknown note ID with a recoverable error and a next step", async () => {
    const reply = await callTool(10, "get_note", { id: "no-such-note" });

    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.structuredContent).toBeUndefined();
    expect(reply.result?.content?.[0]?.text).toContain("Use list_notes");
  });

  it("gives 10 concurrent creates their own note", async () => {
    const texts = Array.from({ length: 10 }, (_, i) => `concurrent note ${i + 1}`);

    const replies = await Promise.all(
      texts.map((text, i) => callTool(20 + i, "create_note", { text })),
    );

    const ids = replies.map((reply) => reply.result?.structuredContent?.id as string);
    expect(new Set(ids).size).toBe(texts.length);

    const readBack = await Promise.all(
      ids.map((id, i) => callTool(40 + i, "get_note", { id })),
    );

    readBack.forEach((reply, i) => {
      expect(reply.result?.structuredContent?.text).toBe(texts[i]);
    });
  });
});
