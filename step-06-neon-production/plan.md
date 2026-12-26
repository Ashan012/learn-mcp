# Step 06 Plan — Production Data Tools on Neon

Ye plan step 06 ko 9 chhote hisson (windows) mein torta hai, taake har window ek naye thread / naye context mein chalao.
Har window ke shuru mein naya thread kholo apne bootcamp Claude project mein, us thread ko bolo:

```text
Read step-06-neon-production/plan.md and do Window N only. Do not start the next window.
```

Har window ke aakhir mein Claude se bolo **commit na kare** (bootcamp rule), aur aap GitHub Desktop mein diff dekh kar commit karo.

> Ye file sirf aapke liye hai. `step-06-neon-production/README.md` kabhi edit nahi karni; likhai `NOTES.md` mein jati hai.
> Agar work-checker extra file par nazar dale to `step-06-done` tag lagane se pehle plan.md hata dena ya apne laptop par kahin aur rakh lena.

---

## Window 1 — Copy step-05 code

**Goal:** Step 05 ka code `step-06-neon-production/` mein aaye aur naya step ban jaye.

Prompt:

```text
Copy my step-05 code into step-06-neon-production/ and set it up as a new step by following "Copying a step" in AGENTS.md, so it deploys as learn-mcp-step-06 with its own resources and my earlier steps keep working while they are graded. Before you create anything, list what you will copy, rename and create, and tell me anything I have to do by hand.
```

**Aap khud (terminal mein, Claude nahi):**
- Agar list mein koi secret set karna ho (jaise `cf workers secrets update ...`), wo command apne terminal mein chalao.
- Naya `BETTER_AUTH_SECRET` `.dev.vars` ke liye generate karna ho to username khud chalao.

**Done jab:**
- `step-06-neon-production/` mein code, `learn-mcp-step-06` naam, apne resources (D1 `learn-mcp-step-06-auth`, KV, Neon branch `step-06`).
- `npm install`, typecheck aur tests pass.
- GitHub Desktop mein commit: `step-06: copy step-05 code`

---

## Window 2 — Plan mode (sirf planning)

**Goal:** Code likhne se pehle production changes ka plan dekhna.

Prompt (plan mode on karna):

```text
Read the Neon and Hyperdrive docs linked in this step. Plan how to make this server's data access production-ready: Hyperdrive in front of Neon, a Neon branch for development and one for production, a least-privilege database role for the server, paginated list tools, a transactional write tool and row-level security. Show me the plan before writing code.
```

**Done jab:**
- Plan parh kar approve kiya. Code abhi nahi likha gaya, koi commit nahi.

---

## Window 3 — Neon branches aur least-privilege connector role

**Goal:** Production branch, dev branch, aur connector role (SQL migration se, `NOBYPASSRLS` ke saath) + test jo `rolbypassrls` check kare.

Prompt:

```text
Use this step's step-06 Neon branch as its production branch, create a dev branch from it, and create a role for the server that can read and write the business tables but not change the schema. Create that role in a SQL migration with NOBYPASSRLS, not in the Neon console: a role made in the console or API joins neon_superuser and gets BYPASSRLS, which skips every policy. Add a test that reads rolbypassrls for the role and fails if it is true. Use two roles: the owner role runs migrations, and the connector role the Worker uses can read and write business rows but can't change the schema and has no BYPASSRLS. Explain what pooling changes.
```

**Done jab:**
- Dev branch Neon mein mojood hai.
- Connector role migration mein hai, aur test `rolbypassrls = false` prove karta hai.
- Tests pass.
- GitHub Desktop mein commit: `step-06: add dev branch and connector role`

---

## Window 4 — Hyperdrive aur query caching off

**Goal:** Hyperdrive production branch ke aage, `cloudflare.config.ts` mein binding, local dev dev branch par, aur query caching off.

Prompt:

```text
Set up Hyperdrive in front of the production branch, bind it in cloudflare.config.ts, and keep using the dev branch locally. Turn Hyperdrive's query caching off for this database, and explain why a cache that doesn't see the company setting could hand one company another's rows (book lesson 19.9). Create the Hyperdrive config with cf as the Hyperdrive section of ../docs/cloudflare-cli-with-your-agent.md says: write hyperdrive.json without the password and tell me the command, and I'll run it in my own terminal and give you the ID.
```

**Aap khud (terminal mein):**
- Claude jo `cf hyperdrive create ...` command de, wo aap apne terminal mein chalao (password wahan prompt par aata hai, chat mein kabhi nahi).
- Claude ko sirf Hyperdrive ID bhejo.
- Local dev ke liye Hyperdrive ki local connection string (password ke saath) git-ignored file ya environment variable mein rakho, `cloudflare.config.ts` mein likhi hui nahi.

**Done jab:**
- `cloudflare.config.ts` mein Hyperdrive binding hai aur caching off hai.
- `hyperdrive.json` mein password nahi hai.
- Typecheck aur tests pass.
- GitHub Desktop mein commit: `step-06: connect Neon through Hyperdrive`

---

## Window 5 — list_orders aur get_sales_summary

**Goal:** Filters + cursor pagination wala `list_orders`, aur totals by month/product/customer wala `get_sales_summary`.

Prompt:

```text
Add list_orders, with filters (date range, customer, product) and cursor pagination, and get_sales_summary, with totals by month, product or customer. Reuse the queries behind answer_business_question where they fit. Keep responses small enough for the model's context.
```

**Done jab:**
- Dono tools registered hain aur local MCP Inspector se test ho gaye.
- Response chhote hain (page + summary, poori table nahi).
- Tests pass.
- GitHub Desktop mein commit: `step-06: add paginated list and summary tools`

---

## Window 6 — create_order (transactional write)

**Goal:** Strict validation wala write tool jo order aur order_items ek transaction mein insert kare.

Prompt:

```text
Add create_order with strict validation. Insert the order and its order_items in one transaction, copying the current product price into unit_price as designed in step 5. Set the right tool annotations, and return a clear, recoverable error when validation fails.
```

**Done jab:**
- Validation fail hon to clear error aata hai, DB mein kuch nahi likha jata.
- Annotations sahi hain (`readOnlyHint: false`, `destructiveHint` sahi).
- Tests pass.
- GitHub Desktop mein commit: `step-06: add transactional create_order tool`

---

## Window 7 — Row-level security: policies aur forTenant helper

**Goal:** Har business table par `ENABLE` + `FORCE ROW LEVEL SECURITY`, sab roles ke liye policy, aur `forTenant(ctx, fn)` helper jo har tool use kare.

Prompt:

```text
Add row-level security to every business table, as book lessons 19.8 and 19.9 teach: ENABLE and FORCE row level security, and a policy for all roles (not only the connector role) with USING (org_id = current_setting('app.tenant_id', true)) and the same WITH CHECK, so a query with no company set sees nothing. Because FORCE applies the policies to the table's owner too, a policy only for the connector role would leave the owner's seed and migration scripts seeing nothing, so make those scripts set the company the same way. Add one forTenant(ctx, fn) helper that opens a transaction, calls set_config('app.tenant_id', $1, true) with the company from the verified token as a parameter, runs the tool's queries and commits, and make every tool use it.
```

**Done jab:**
- Har business table par RLS enabled + forced hai, policy `USING` aur `WITH CHECK` dono ka same expression rakhti hai.
- Seed/migration scripts company set karte hain.
- Har tool `forTenant` ke andar chal raha hai.
- Tests pass.
- GitHub Desktop mein commit: `step-06: enforce row-level security with forTenant helper`

---

## Window 8 — RLS ke baqi gaps band karna (lesson 19.10)

**Goal:** Wo cheezein band karna jo RLS cover nahi karta.

Prompt:

```text
Close the gaps from lesson 19.10: make every "not found" identical whether the row is missing or belongs to another company, make sure the connector role can't reach a SECURITY DEFINER function, a view that isn't security_invoker or a materialized view, and that neither role may TRUNCATE a table (row-level security doesn't apply to TRUNCATE), and keep rows out of logs and errors. Confirm Hyperdrive query caching is off for this database too. Add short tests or migration checks for each gap.
```

**Done jab:**
- Missing aur doosri company ka row — dono par wahi "not found" error.
- Connector role kisi `SECURITY DEFINER` function, non-`security_invoker` view ya materialized view tak nahi pohanch sakta.
- Kisi bhi role ke paas `TRUNCATE` nahi.
- Logs aur errors mein rows nahi jatin.
- Tests pass.
- GitHub Desktop mein commit: `step-06: close row-level security gaps`

---

## Window 9 — Data matrix test, planted bugs aur query check

**Goal:** Data matrix test jo doosri company ke tor par har table aur tool try kare; us par planted bugs; phir teesra bug jo matrix nahi pakad sakta; aur query check jo usay pakadta hai; aur NOTES.md mein likhna ke kaun sa check kaun sa bug pakadta hai.

Prompt:

```text
Finally add a data matrix test (lesson 19.12) that acts as one company against every table and tool, and plant two bugs that the matrix must catch before you remove them: a policy whose WITH CHECK is true (a policy with no WITH CHECK at all wouldn't leak, because PostgreSQL then checks new rows with USING), and a query outside forTenant. Then plant a third, a tool query with no org_id in its WHERE clause, and show that the matrix can't catch it, because row-level security still hides the other company's rows. Add a check of the queries themselves that does catch it (for example a test that runs each tool's queries as a role that bypasses row-level security on a test database, or a search that fails when a business query has no org_id filter), and explain in NOTES.md which check catches which bug.
```

**Done jab:**
- Data matrix test pass hai aur dono planted bugs usay fail karwate hain (bugs hata diye gaye hain).
- Teesra bug (bina `org_id` wali query) matrix se nahi pakda gaya — aur query check usay pakadta hai.
- `NOTES.md` mein saaf likha hai kaun sa check kaun sa bug pakadta hai.
- GitHub Desktop mein commit: `step-06: add data matrix and query checks`

---

## Window 10 — Deploy, Claude/ChatGPT test aur submit

**Goal:** Production branch par migrations, deploy, Claude aur ChatGPT mein test, screenshots, NOTES.md aur tag.

Prompt:

```text
Run the migrations against the production branch, deploy, and give me prompts to try in Claude and ChatGPT that page through orders, ask for summaries and create an order. Show me how to confirm the requests went through Hyperdrive.
```

**Aap khud karo:**
- Deploy ke baad Claude aur ChatGPT mein prompts try karo: orders page karna, summary maangna, order create karna.
- Screenshots `step-06-neon-production/claude.png` aur `step-06-neon-production/chatgpt.png` mein save karo (paging through orders aur creating an order dikhe; private cheezein crop karo).
- `NOTES.md`:
  - Pehli line: is step ka live `/mcp` URL
  - Practice questions ke jawab: `Practice: 1 B, 2 D, ...` (pehle khud solve karo, phir answers kholo)
  - Aakhir mein 3 lines reflection: kya seekha, kya mushkil tha aur kaise nikla, aage khud kya seekhna hai
  - Hyperdrive confirmation ka tareeqa (logs/traces se) bhi likh sakte ho
- Work-checker skill chala kar check karo.
- GitHub Desktop mein commit, phir **History** → commit par right-click → **Create Tag…** → `step-06-done` → **Push origin**.
- Submission form update karo: fork URL, last step 06, live server URL.

---

## Progress

- [x] Window 1 — Copy step-05 code
- [x] Window 2 — Plan mode
- [ ] Window 3 — Neon branches + connector role
- [ ] Window 4 — Hyperdrive + caching off
- [ ] Window 5 — list_orders + get_sales_summary
- [ ] Window 6 — create_order
- [ ] Window 7 — RLS policies + forTenant
- [ ] Window 8 — RLS gaps (19.10)
- [ ] Window 9 — Data matrix + planted bugs + query check
- [ ] Window 10 — Deploy, Claude/ChatGPT test, NOTES.md, tag, submit
