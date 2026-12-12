# Step 02 — Designing Good Tools

Live MCP URL: https://learn-mcp-step-02.helloo01.workers.dev/mcp

## What this server does

Four notes tools backed by Workers KV (binding `NOTES`, namespace
`learn-mcp-step-02-notes`), not by the Worker's memory, because Cloudflare runs
many copies of a Worker and any copy may answer the next call.

- `list_notes`: one page of note summaries (id, preview, date), newest first.
- `get_note`: one note's full text, by ID.
- `create_note`: saves a new note and returns its ID.
- `delete_note`: permanently deletes a note, with `destructiveHint: true`.

## Practice questions

Practice: (write your ten answers on this line, for example `1 B, 2 B, 3 C, 4 D, 5 A, 6 B, 7 D, 8 A, 9 C, 10 D

## Reflection

- What I learned: i learned when you add connector so name and permisions is too important
- What was hard and how I got past it: everything is easy 
- What I will learn next on my own: authentication
