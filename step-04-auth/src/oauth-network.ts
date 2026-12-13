/**
 * Fetch transport for Client ID Metadata Documents (CIMD).
 *
 * Better Auth requires a transport that resolves a host once, rejects special
 * addresses and pins the connection. Workers' fetch does not expose name
 * resolution, so this module enforces what the runtime can: HTTPS only, no
 * credentials, and no redirects. A 304 is allowed through because the CIMD
 * cache revalidates a stored document with If-None-Match.
 */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export type ClientMetadataFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export async function fetchClientMetadataResource(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));

  if (url.protocol !== "https:") {
    throw new Error("A client metadata URL must use HTTPS.");
  }

  if (url.username || url.password) {
    throw new Error("A client metadata URL must not carry credentials.");
  }

  const response = await fetch(url, { ...init, redirect: "manual" });

  if (REDIRECT_STATUSES.has(response.status)) {
    await response.body?.cancel();
    throw new Error(
      `Refused client metadata redirect (${response.status}) at ${url.origin}.`,
    );
  }

  return response;
}
