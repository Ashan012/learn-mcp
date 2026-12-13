import { beforeAll, describe, expect, it } from "vitest";
import { authFor, callTool, rpc, seedMembership } from "./support";

const ALICE = { userId: "user-alice", orgId: "org-alice" };
const BOB = { userId: "user-bob", orgId: "org-bob" };

const alice = authFor(ALICE.userId, ALICE.orgId);
const bob = authFor(BOB.userId, BOB.orgId);

beforeAll(async () => {
  await seedMembership(ALICE.userId, ALICE.orgId, "admin");
  await seedMembership(BOB.userId, BOB.orgId, "member");
});

async function createNote(authInfo: ReturnType<typeof authFor>, id: number, text: string) {
  const reply = await callTool(authInfo, id, "create_note", { text });
  expect(reply.result?.isError).toBeFalsy();
  return reply.result?.structuredContent?.id as string;
}

describe("notes tools", () => {
  it("creates a note and reads it back by ID", async () => {
    const text = "Called Ali at Karachi Foods, wants a price list on Friday.";
    const id = await createNote(alice, 1, text);

    const fetched = await callTool(alice, 2, "get_note", { id });

    expect(fetched.result?.isError).toBeFalsy();
    expect(fetched.result?.structuredContent).toMatchObject({ id, text });
  });

  it("lists one user's notes only, as short summaries", async () => {
    const mine = await createNote(alice, 3, "Alice: first account note.");
    await createNote(bob, 4, "Bob: a note Alice must never see.");

    const reply = await callTool(alice, 5, "list_notes", { limit: 50 });
    const notes = reply.result?.structuredContent?.notes as Array<{ id: string; preview: string }>;

    expect(notes.map((note) => note.id)).toContain(mine);
    expect(notes.map((note) => note.preview).join(" ")).not.toContain("Bob:");
    for (const note of notes) {
      expect(Object.keys(note).sort()).toEqual(["createdAt", "id", "preview"]);
    }
  });

  it("denies reading another user's note by a guessed ID", async () => {
    const id = await createNote(alice, 6, "Alice: private pricing note.");

    const reply = await callTool(bob, 7, "get_note", { id });

    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content?.[0]?.text).toContain("No note with ID");
    expect(reply.result?.structuredContent).toBeUndefined();
  });

  it("denies deleting another user's note", async () => {
    const id = await createNote(alice, 8, "Alice: note Bob may not delete.");

    const reply = await callTool(bob, 9, "delete_note", { id });

    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content?.[0]?.text).toContain("nothing was deleted");

    const stillThere = await callTool(alice, 10, "get_note", { id });
    expect(stillThere.result?.isError).toBeFalsy();
  });

  it("omits nextCursor on the last page and gives 10 concurrent creates their own ID", async () => {
    const texts = Array.from({ length: 10 }, (_, i) => `concurrent note ${i + 1}`);

    const replies = await Promise.all(
      texts.map((text, i) => callTool(alice, 20 + i, "create_note", { text })),
    );

    const ids = replies.map((reply) => reply.result?.structuredContent?.id as string);
    expect(new Set(ids).size).toBe(texts.length);

    const page = await callTool(alice, 40, "list_notes", { limit: 50 });
    expect(page.result?.structuredContent).not.toHaveProperty("nextCursor");
  });
});

describe("notes as resources", () => {
  it("lists only the caller's notes as resources", async () => {
    const mine = await createNote(alice, 41, "Alice: a note for the resource list.");
    await createNote(bob, 42, "Bob: not Alice's resource.");

    const reply = await rpc(alice, 43, "resources/list");
    const resources = reply.result?.resources as Array<{ uri: string }>;
    const uris = resources.map((resource) => resource.uri);

    expect(uris).toContain(`note://${mine}`);
    expect(uris.filter((uri) => uri.includes("Bob"))).toHaveLength(0);
  });

  it("reads a note's full text, and refuses another user's URI", async () => {
    const text = "Customer asked for net 30 terms, decision next week.";
    const id = await createNote(alice, 44, text);

    const allowed = await rpc(alice, 45, "resources/read", { uri: `note://${id}` });
    const contents = allowed.result?.contents as Array<{ text: string }> | undefined;
    expect(contents?.[0]?.text).toBe(text);

    const denied = await rpc(bob, 46, "resources/read", { uri: `note://${id}` });
    expect(denied.error?.message).toContain("No note with ID");
  });

  it("still lists the note://{id} template", async () => {
    const reply = await rpc(alice, 47, "resources/templates/list");
    const templates = reply.result?.resourceTemplates as Array<{ uriTemplate: string }>;

    expect(templates.map((template) => template.uriTemplate)).toContain("note://{id}");
  });
});

describe("the summarize_notes prompt", () => {
  it("is listed with an optional tag argument", async () => {
    const reply = await rpc(alice, 48, "prompts/list");
    const prompts = reply.result?.prompts as Array<{
      name: string;
      arguments?: Array<{ name: string; required?: boolean }>;
    }>;

    const prompt = prompts.find((entry) => entry.name === "summarize_notes");
    expect(prompt).toBeDefined();
    expect(prompt?.arguments?.find((argument) => argument.name === "tag")?.required).toBeFalsy();
  });

  it("returns a message that sends the model to the notes tools", async () => {
    const reply = await rpc(alice, 49, "prompts/get", {
      name: "summarize_notes",
      arguments: { tag: "Karachi" },
    });
    const messages = reply.result?.messages as Array<{
      content: { text: string };
    }>;

    expect(messages[0]?.content.text).toContain("Karachi");
    expect(messages[0]?.content.text).toContain("list_notes");
  });
});
