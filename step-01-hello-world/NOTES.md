# Step 01 — Hello World

Live MCP URL: https://learn-mcp-step-01.hellooo1.workers.dev/mcp

## What this server does

A minimal remote MCP server on Cloudflare Workers. `/mcp` is served by Cloudflare's
stateless `createMcpHandler` with MCP SDK v2; the handler is created once at module
level, and its factory builds a fresh `McpServer` for every request, so nothing
about a request is kept between calls.

Two tools:

- `greet`: takes a required `name` and returns a friendly greeting.
- `get_time`: takes an optional IANA `timezone` and returns the current time there.

There is no auth yet (auth starts in step 04).

## Run it locally

```bash
cd step-01-hello-world
npm install
npm run dev
```

`wrangler dev` serves `http://localhost:8787/mcp`.

To test with the MCP Inspector, run `npx @modelcontextprotocol/inspector` and point
it at that local URL.

## Test

```bash
npm run typecheck   # wrangler types && tsc
npm test            # Vitest in the Workers runtime
```

## Deploy

```bash
npx wrangler login
npm run deploy      # deploys the Worker learn-mcp-step-01
```

The MCP endpoint is the Worker URL plus `/mcp`:
`https://learn-mcp-step-01.hellooo1.workers.dev/mcp`

## Connect it

- **Claude:** Customize → Connectors → Add custom connector, with the `/mcp` URL and
  no authentication. In a chat: **+** beside the message box → Connectors → toggle on.
- **ChatGPT:** chatgpt.com/plugins → **+** → Add custom MCP server, same URL and no
  authentication → Create as a plugin, then install it. In a chat, type `@` and
  choose the plugin.

## Practice questions

Practice: 1 B, 2 D, 3 A, 4 B, 5 A, 6 C, 7 B, 8 D, 9 C, 10 B

## Reflection

- What I learned: build mcp server and deploy on clouflare
- What was hard and how I got past it: to understand typescript
- What I will learn next on my own: databases
