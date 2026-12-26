import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * A DELIBERATELY bad tool, for comparison only.
 *
 * Never registered on the server: nothing imports this file, so it is not
 * deployed. It shows what the model would be given if tool design were an
 * afterthought. Compare it with a step 5 tool in ./server.ts.
 */
export function registerBadNotesTool(server: McpServer): void {
  server.registerTool(
    "notes",
    {
      // No title, no description: the model has to guess what this does.

      // Loose schema: every value is a bare string or anything at all, so a
      // wrong call type-checks and reaches the handler.
      inputSchema: z.object({
        action: z.string(),
        // Zod's any: deliberately unconstrained (the codebase rule against
        // `any` is being broken on purpose here).
        data: z.any(),
      }),

      // No output schema and no annotations: the host assumes the worst case
      // and cannot tell a read from a write.
    },
    async () => {
      // Returns "ok" with no ID and no structure, so the model cannot refer
      // to what it just did or recover from a mistake.
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
