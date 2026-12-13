/**
 * The two pages the OAuth provider redirects a person to. They are plain HTML
 * on purpose: the point of this step is the token flow, not a front end.
 */

const PAGE_CSS = `
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0; min-height: 100vh;
         display: grid; place-items: center; background: Canvas; color: CanvasText; }
  main { width: min(26rem, 90vw); padding: 2rem; border: 1px solid GrayText;
         border-radius: 0.75rem; }
  h1 { font-size: 1.25rem; margin: 0 0 1rem; }
  label { display: block; margin: 0.75rem 0 0.25rem; font-weight: 600; }
  input { width: 100%; box-sizing: border-box; padding: 0.5rem; font: inherit; }
  .actions { display: flex; gap: 0.5rem; margin-top: 1.25rem; }
  button { font: inherit; padding: 0.5rem 0.9rem; border-radius: 0.4rem;
           border: 1px solid GrayText; background: ButtonFace; color: ButtonText;
           cursor: pointer; }
  button.primary { background: ButtonText; color: ButtonFace; }
  p.hint, p.error { font-size: 0.9rem; }
  p.error { color: #b00020; min-height: 1.2em; }
  code { overflow-wrap: anywhere; }
`;

function html(body: string): Response {
  return new Response(body, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // These pages carry no data of their own, but they sit on the auth path.
      "cache-control": "no-store",
    },
  });
}

export function signInPage(): Response {
  return html(`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in · Stockroom notes</title>
<style>${PAGE_CSS}</style>
<main>
  <h1>Sign in to Stockroom notes</h1>
  <p class="hint">Use any email and a password of 8 or more characters. A new
  email creates an account and its own company.</p>
  <form id="form">
    <label for="name">Your name (new accounts only)</label>
    <input id="name" name="name" autocomplete="name">
    <label for="email">Email</label>
    <input id="email" name="email" type="email" autocomplete="email" required>
    <label for="password">Password</label>
    <input id="password" name="password" type="password"
           autocomplete="current-password" minlength="8" required>
    <p class="error" id="error"></p>
    <div class="actions">
      <button class="primary" id="signin" type="submit">Sign in</button>
      <button id="signup" type="button">Create account</button>
    </div>
  </form>
</main>
<script>
  const errorBox = document.getElementById("error");
  const fields = () => ({
    email: document.getElementById("email").value,
    password: document.getElementById("password").value,
    name: document.getElementById("name").value,
  });

  async function post(path, body) {
    const response = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.message || data.error || "That did not work.");
    }
    // Back to the authorize endpoint with the same signed query, now that the
    // browser holds a session cookie.
    location.assign("/api/auth/oauth2/authorize?" + location.search.slice(1));
  }

  document.getElementById("form").addEventListener("submit", async (event) => {
    event.preventDefault();
    errorBox.textContent = "";
    try {
      await post("/api/auth/sign-in/email", fields());
    } catch (error) {
      errorBox.textContent = error.message;
    }
  });

  document.getElementById("signup").addEventListener("click", async () => {
    errorBox.textContent = "";
    try {
      await post("/api/auth/sign-up/email", fields());
    } catch (error) {
      errorBox.textContent = error.message;
    }
  });
</script>
</html>`);
}

export function consentPage(): Response {
  return html(`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Allow access · Stockroom notes</title>
<style>${PAGE_CSS}</style>
<main>
  <h1>Allow this app to use your notes?</h1>
  <p class="hint">Client: <code id="client"></code></p>
  <p class="hint">Requested scopes: <code id="scope"></code></p>
  <p class="error" id="error"></p>
  <div class="actions">
    <button class="primary" id="accept">Allow</button>
    <button id="deny">Cancel</button>
  </div>
</main>
<script>
  const params = new URLSearchParams(location.search);
  document.getElementById("client").textContent = params.get("client_id") || "(unknown)";
  document.getElementById("scope").textContent = params.get("scope") || "(none)";

  async function decide(accept) {
    const errorBox = document.getElementById("error");
    errorBox.textContent = "";
    try {
      const response = await fetch("/api/auth/oauth2/consent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accept, oauth_query: location.search.slice(1) }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data.message || data.error || "Consent failed.");
      }
      location.assign(data.url);
    } catch (error) {
      errorBox.textContent = error.message;
    }
  }

  document.getElementById("accept").addEventListener("click", () => decide(true));
  document.getElementById("deny").addEventListener("click", () => decide(false));
</script>
</html>`);
}
