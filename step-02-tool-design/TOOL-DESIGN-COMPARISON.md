# Bad vs good tool design

`src/bad-example.ts` holds one deliberately bad tool. It is not registered on the
server (nothing imports it), so it never deploys. Compare it with `create_note`
in `src/server.ts`.

| | Bad: `notes` | Good: `create_note` |
| --- | --- | --- |
| **Name** | `notes` — a noun, the same word users say when they mean list, read, write or delete | `create_note` — one action, one object, the words a user would type |
| **Title** | none | "Create a note" |
| **Description** | none: the model must guess from the name | says what it does, what it returns, and that each call makes a new note |
| **Input schema** | `action: string`, `data: any` | `text: string`, 1 to 2000 characters, described |
| **Output schema** | none | `id` and `createdAt`, both described |
| **Structured output** | `"ok"` | `structuredContent` plus a short text summary |
| **Annotations** | none, so the host assumes the worst case | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false` |
| **Errors** | none: every call "succeeds" | recoverable errors that name the next tool to call |

## Why the good version gets called correctly more often

1. **Clients search tools by words.** claude.ai loads a connector's tools on
   demand and shows the model only the ones that match the user's request. "Add
   a note for Ali" matches `create_note`; it does not match `notes` any better
   than `list_notes` or `delete_note`, so the vague tool competes with itself.
2. **The description is the only thing the model reads before choosing.** With
   no description, the model decides from a noun that names nothing. With one,
   it knows when to call this tool and when to call `list_notes` instead.
3. **A loose schema moves the mistake from the client to the server.**
   `data: any` accepts `{"action":"create","data":42}`, which reaches the
   handler and fails there. `text: z.string().min(1).max(2000)` fails at the
   edge with a message the model can act on.
4. **No annotations means no safe defaults.** A host cannot auto-approve a read
   or warn before a write when every tool looks alike, so either every call
   prompts or none does.
5. **`"ok"` is a dead end.** Without an ID the model cannot fetch, update or
   delete what it just made, and without structured content a widget cannot
   render it. `{ id, createdAt }` turns one call into a usable reference.

The lesson is the order of the work: name and description first, schema second,
output third, annotations last. A tool that is well implemented but badly
described is a tool the model will not use.
