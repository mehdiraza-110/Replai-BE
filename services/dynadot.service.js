// Dynadot DNS (registrar for the domains moved over from PlusVibe). Uses the classic api3 endpoint with the account key.
// Dynadot only lets you read a domain's records when it uses Dynadot DNS in the "records" form, and writes replace the whole
// set (unless add_dns_to_current_setting=yes), so onboarding writes the complete set Postal needs in one call.
const BASE = "https://api.dynadot.com/api3.json";

let transport = null;
const setTransport = (fn) => { transport = fn; };
const configured = () => Boolean(transport || process.env.DYNADOT_API_PROD_KEY);
const fail = (message, statusCode = 502) => Object.assign(new Error(message), { statusCode });

// Dynadot handles one request at a time per account and answers "processing another request" / "try it later" when busy:
// calls go through one queue here and a busy answer is retried with a pause instead of failing the domain.
const BUSY = /processing another request|try it later|too many|frequent/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let queue = Promise.resolve();

async function rawCall(params) {
  const url = `${BASE}?${new URLSearchParams({ key: process.env.DYNADOT_API_PROD_KEY, ...params })}`;
  return fetch(url, { signal: AbortSignal.timeout(60000) }).then((r) => r.json().catch(() => ({})));
}

function call(params) {
  if (!configured()) return Promise.reject(fail("Dynadot isn't configured on this server.", 503));
  if (transport) return Promise.resolve(transport(params));
  const run = async () => {
    let out;
    for (let attempt = 0; attempt < 6; attempt++) {
      try { out = await rawCall(params); } catch (e) { out = { Response: { Error: `try it later (${e.name})` } }; }
      if (!BUSY.test(JSON.stringify(out))) return out;
      await sleep(4000 * (attempt + 1));
    }
    return out;
  };
  const result = queue.then(run, run);
  queue = result.catch(() => {});
  return result;
}

let listCache = null;
async function listDomains() {
  if (!transport && listCache && Date.now() - listCache.at < 300000) return listCache.names;
  const out = await call({ command: "list_domain" });
  const body = out.ListDomainInfoResponse;
  if (!body || body.Status !== "success") throw fail(`Dynadot: ${out.Response?.Error || body?.Error || "could not list domains"}`);
  const names = (body.MainDomains || []).map((d) => String(d.Name).toLowerCase());
  listCache = { at: Date.now(), names };
  return names;
}

const rel = (name, domain) => { const n = String(name).toLowerCase(); return n === domain ? "" : n.endsWith(`.${domain}`) ? n.slice(0, -domain.length - 1) : n; };

/**
 * Replaces the domain's whole record set with `records` (the shape postalOnboarding.recordsFrom produces). The old set (PlusVibe's
 * mail records) is deliberately dropped: the domain is being moved to our mail server. Returns what it wrote.
 */
async function applyRecords(domain, records, { dryRun = false } = {}) {
  domain = String(domain).toLowerCase();
  const params = { command: "set_dns2", domain, ttl: "600", add_dns_to_current_setting: "no" };
  let main = 0, sub = 0;
  const written = [];
  for (const r of records) {
    const name = rel(r.name, domain);
    const type = r.type.toLowerCase();
    if (r.type === "MX") {
      const [, prio, host] = /^(\d+)\s+(.+)$/.exec(r.value) || [null, "10", r.value];
      Object.assign(params, { [`main_record_type${main}`]: "mx", [`main_record${main}`]: host.replace(/\.$/, ""), [`main_recordx${main}`]: prio });
      main += 1;
    } else if (name === "") {
      Object.assign(params, { [`main_record_type${main}`]: type, [`main_record${main}`]: r.value });
      main += 1;
    } else {
      Object.assign(params, { [`subdomain${sub}`]: name, [`sub_record_type${sub}`]: type, [`sub_record${sub}`]: r.value });
      sub += 1;
    }
    written.push(r.key);
  }
  if (main > 20 || sub > 100) throw fail("Too many records for Dynadot.");
  if (dryRun) return { added: written, alreadyThere: [], conflicts: [], replaced: true };
  const out = await call(params);
  const body = out.SetDnsResponse || out.SetDns2Response || {};
  if (Number(body.ResponseCode) !== 0 && body.Status !== "success") throw fail(`Dynadot: ${body.Error || out.Response?.Error || "could not set DNS"}`);
  return { added: written, alreadyThere: [], conflicts: [], replaced: true };
}

module.exports = { configured, listDomains, applyRecords, setTransport };
