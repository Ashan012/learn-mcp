import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once when the Worker starts. It holds no request data: every call
// runs the factory to build a fresh McpServer for that request only.
//
// The server needs the handler's notifier so a write can tell listening
// clients the resource list changed. The closure runs at request time, long
// after `handler` is assigned, so referring to it here is safe.
const handler = createMcpHandler(() => createServer(handler.notify), { route: "/mcp" });

const LANDING_PAGE = `learn-mcp-step-03: Stockroom's notes MCP server.

Tools: list_notes, get_note, create_note, delete_note (stored in Workers KV).
Resources: each note at note://{id}, listed with resources/list.
Prompts: summarize_notes, optionally for one tag.

This is an MCP server, not a website. Point an MCP client at the endpoint below:
  POST /mcp  (Streamable HTTP)
`;

export default {
  fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);

    if (pathname === "/mcp") {
      return handler(request, env, ctx);
    }

    if (pathname === "/") {
      return new Response(LANDING_PAGE, {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    return new Response("Not found. The MCP endpoint is /mcp.\n", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  },
} satisfies ExportedHandler<Env>;
