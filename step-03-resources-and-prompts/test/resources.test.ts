import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

type JsonRpcReply = {
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
};

type ResourceEntry = { uri: string; name: string; title?: string; mimeType?: string };

const MCP_ENDPOINT = "https://example.com/mcp";

/**
 * Sends one JSON-RPC request through the Worker, the way a client does. The
 * handler answers as JSON or as a one-event SSE stream, so both are decoded.
 */
async function rpc(
  id: number,
  method: string,
  params: Record<string, unknown> = {},
): Promise<JsonRpcReply> {
  const response = await exports.default.fetch(MCP_ENDPOINT, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });

  expect(response.status).toBe(200);
  return parseJsonRpc(await response.text());
}

function parseJsonRpc(body: string): JsonRpcReply {
  const trimmed = body.trim();

  if (trimmed.startsWith("{")) {
    return JSON.parse(trimmed) as JsonRpcReply;
  }

  for (const line of trimmed.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice("data:".length).trim();
    if (data.startsWith("{")) {
      return JSON.parse(data) as JsonRpcReply;
    }
  }

  throw new Error(`No JSON-RPC payload in response: ${trimmed.slice(0, 200)}`);
}

async function createNote(id: number, text: string): Promise<string> {
  const reply = await rpc(id, "tools/call", { name: "create_note", arguments: { text } });
  const noteId = reply.result?.structuredContent as { id?: string } | undefined;
  expect(typeof noteId?.id).toBe("string");
  return noteId!.id!;
}

describe("notes as resources", () => {
  it("lists a note://{id} resource template", async () => {
    const reply = await rpc(1, "resources/templates/list");
    const templates = reply.result?.resourceTemplates as Array<{ uriTemplate: string }>;

    expect(templates.map((template) => template.uriTemplate)).toContain("note://{id}");
  });

  it("lists each note as a resource, without its full text", async () => {
    const text = "Called Ali at Karachi Foods about the Friday price list.";
    const id = await createNote(2, text);

    const reply = await rpc(3, "resources/list");
    const resources = reply.result?.resources as ResourceEntry[];
    const mine = resources.find((resource) => resource.uri === `note://${id}`);

    expect(mine).toBeDefined();
    expect(mine?.name).toBe(id);
    expect(mine?.mimeType).toBe("text/plain");
    expect(mine?.title).toContain("Karachi Foods");
  });

  it("reads a note's full text over MCP", async () => {
    const text = "Customer asked for net 30 terms, decision next week.";
    const id = await createNote(4, text);

    const reply = await rpc(5, "resources/read", { uri: `note://${id}` });
    const contents = reply.result?.contents as Array<{ uri: string; text: string }>;

    expect(reply.error).toBeUndefined();
    expect(contents[0]?.uri).toBe(`note://${id}`);
    expect(contents[0]?.text).toBe(text);
  });

  it("answers an unknown note URI with an error, not empty text", async () => {
    const reply = await rpc(6, "resources/read", { uri: "note://no-such-note" });

    expect(reply.result).toBeUndefined();
    expect(reply.error?.message).toContain("No note with ID");
  });

  it("stops listing a note once it is deleted", async () => {
    const id = await createNote(7, "Note that will be deleted.");
    await rpc(8, "tools/call", { name: "delete_note", arguments: { id } });

    const reply = await rpc(9, "resources/list");
    const resources = reply.result?.resources as ResourceEntry[];

    expect(resources.map((resource) => resource.uri)).not.toContain(`note://${id}`);
  });
});

describe("the summarize_notes prompt", () => {
  it("is listed with an optional tag argument", async () => {
    const reply = await rpc(10, "prompts/list");
    const prompts = reply.result?.prompts as Array<{
      name: string;
      arguments?: Array<{ name: string; required?: boolean }>;
    }>;

    const prompt = prompts.find((entry) => entry.name === "summarize_notes");
    expect(prompt).toBeDefined();
    expect(prompt?.arguments?.map((argument) => argument.name)).toContain("tag");
    expect(prompt?.arguments?.find((argument) => argument.name === "tag")?.required).toBeFalsy();
  });

  it("returns a message that sends the model to the notes tools and resources", async () => {
    const reply = await rpc(11, "prompts/get", {
      name: "summarize_notes",
      arguments: { tag: "Karachi" },
    });
    const messages = reply.result?.messages as Array<{
      role: string;
      content: { type: string; text: string };
    }>;

    expect(reply.error).toBeUndefined();
    expect(messages[0]?.role).toBe("user");
    expect(messages[0]?.content.text).toContain("Karachi");
    expect(messages[0]?.content.text).toContain("list_notes");
    expect(messages[0]?.content.text).toContain("note://");
  });

  it("works without the optional tag", async () => {
    const reply = await rpc(12, "prompts/get", { name: "summarize_notes", arguments: {} });

    expect(reply.error).toBeUndefined();
    expect(reply.result?.messages).toHaveLength(1);
  });
});
