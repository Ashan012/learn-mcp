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

describe("statelessness", () => {
  it("gives 20 concurrent greet calls their own name back", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `learner-${i + 1}`);

    const replies = await Promise.all(
      names.map((name, i) => callTool(i + 1, "greet", { name })),
    );

    replies.forEach((reply, i) => {
      expect(reply.error).toBeUndefined();
      expect(reply.result?.isError).toBeFalsy();
      expect(reply.result?.structuredContent?.greeting).toBe(
        `Hello, ${names[i]}! Welcome to Stockroom.`,
      );
    });
  });

  it("answers a bad time zone with a recoverable error", async () => {
    const reply = await callTool(21, "get_time", { timezone: "Mars/Olympus" });

    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.structuredContent).toBeUndefined();
    expect(reply.result?.content?.[0]?.text).toContain("Unknown time zone");
  });
});
