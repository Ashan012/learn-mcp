import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once when the Worker starts. It holds no request data: every call
// runs createServer() to build a fresh McpServer for that request only.
const handler = createMcpHandler(createServer, { route: "/mcp" });

const LANDING_PAGE = `learn-mcp-step-01: Stockroom's hello-world MCP server.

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
