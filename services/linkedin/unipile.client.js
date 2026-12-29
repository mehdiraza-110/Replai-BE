// HTTP client for Unipile's v2 API (https://developer.unipile.com/v2.0). It signs in to a person's LinkedIn account and
// acts as them. Env: UNIPILE_API_KEY (LinkedIn is off without it) and optionally UNIPILE_API_URL.

const TIMEOUT_MS = 45_000;

const baseUrl = () => String(process.env.UNIPILE_API_URL || "https://api.unipile.com").trim().replace(/\/+$/, "");
const apiKey = () => String(process.env.UNIPILE_API_KEY || "").trim();
const isConfigured = () => Boolean(apiKey());

/** `upstream` is what Unipile said, for the engine to decide what to do next. */
const fail = (message, statusCode, upstream = null) => Object.assign(new Error(message), { statusCode, code: "LINKEDIN_UPSTREAM", upstream });

async function request(method, path, { query, body } = {}) {
  if (!isConfigured()) throw Object.assign(new Error("LinkedIn is not set up on this server."), { statusCode: 503, code: "LINKEDIN_NOT_CONFIGURED" });
  const url = new URL(`${baseUrl()}/v2${path}`);
  for (const [key, value] of Object.entries(query || {})) if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, value);
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { "X-API-KEY": apiKey(), Accept: "application/json", ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    // The request may or may not have reached LinkedIn.
    throw fail("LinkedIn did not answer. Try again in a moment.", 502, { status: 0, type: "", detail: "" });
  }
  const payload = await res.json().catch(() => null);
  if (res.ok) return payload;
  const upstream = { status: res.status, type: String(payload?.type || ""), detail: String(payload?.detail || payload?.message || "") };
  // A 401 or 403 must not reach the browser as is: it would read as the person's own SendVybe session ending.
  throw fail(upstream.detail || "LinkedIn refused the request.", res.status >= 500 || res.status === 401 || res.status === 403 ? 502 : res.status, upstream);
}

module.exports = { request, isConfigured };
