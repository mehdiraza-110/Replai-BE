// HTTP client for CloseVybe (docs/partner-api.md in that repo).
// Env: CLOSEVYBE_API_URL (ends before /api/v1) and CLOSEVYBE_PARTNER_SECRET. Calling is off unless both are set.

const TIMEOUT_MS = 60_000;

const baseUrl = () => String(process.env.CLOSEVYBE_API_URL || "").trim().replace(/\/+$/, "");
const partnerSecret = () => String(process.env.CLOSEVYBE_PARTNER_SECRET || "").trim();
const isConfigured = () => Boolean(baseUrl() && partnerSecret());

const fail = (message, statusCode = 502, code = "CALLING_UPSTREAM") => Object.assign(new Error(message), { statusCode, code });

/** One request. Resolves to the response's `data`; a refusal keeps CloseVybe's message, which is written for people. */
async function request(method, path, { token, body } = {}) {
  if (!isConfigured()) throw fail("Calling is not set up on this server.", 503, "CALLING_NOT_CONFIGURED");
  let res;
  try {
    res = await fetch(`${baseUrl()}/api/v1${path}`, {
      method,
      headers: { Authorization: `Bearer ${token || partnerSecret()}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw fail("The calling service did not answer. Try again in a moment.");
  }
  const payload = await res.json().catch(() => null);
  if (res.ok) return payload?.data;
  // A 401 or 403 from upstream must not reach the browser as is: it would read as the person's own session ending.
  if (res.status === 401) throw fail("The calling service rejected this workspace's key.", 502, "CALLING_TOKEN_REJECTED");
  const status = res.status >= 500 || res.status === 403 ? 502 : res.status;
  throw fail(payload?.message || "The calling service refused the request.", status);
}

module.exports = { request, isConfigured };
