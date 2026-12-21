// Verifies the per-domain mailbox cap and the hidden ("blacked") mailboxes: which ones are chosen, that they vanish from the app,
// that the backend API works only with a valid key, its send limit, and that hiding can be undone. The mail transport is stubbed.
//   ./dev-local.sh node scripts/blacked-mailboxes-test.js
const BE = require("path").resolve(__dirname, "..");
const assert = require("assert");
const http = require("http");
const express = require("express");
const mailTransport = require(`${BE}/services/mailTransport.service`);
const sent = [];
mailTransport.sendRawEmail = async ({ mailbox, to }) => { sent.push({ from: mailbox.email, to }); return "provider-id"; };
process.env.BLACKED_DAILY_SEND_CAP = "2";
const db = require(`${BE}/config/db.config`);
const blacked = require(`${BE}/services/blackedMailbox.service`);
const mailboxService = require(`${BE}/services/mailbox.service`);

let pass = 0, fail = 0;
const check = (name, fn) => Promise.resolve().then(fn).then(() => { pass++; console.log("  PASS", name); }, (e) => { fail++; console.log("  FAIL", name, "->", e.message); });
const stamp = Date.now();

(async () => {
  const ws = (await db.query(`INSERT INTO workspaces (name, slug) VALUES ($1,$2) RETURNING id`, [`Blacked ${stamp}`, `blacked-${stamp}`])).rows[0].id;
  const name = `blacked${stamp}.example`;
  const dom = (await db.query(`INSERT INTO domains (domain, registrar, dns_provider, provider, status, spf_status, dkim_status, dmarc_status, mx_status, workspace_id) VALUES ($1,'Porkbun','Porkbun','Postal','Verified','Success','Success','Success','Success',$2) RETURNING id`, [name, ws])).rows[0].id;
  const mk = async (local, status) => {
    const id = (await db.query(`INSERT INTO mailboxes (domain_id, email, local_part, display_name, status, daily_limit, warmup_stage, provider, workspace_id, market_daily_limit) VALUES ($1,$2,$3,$4,$5,20,'Steady State','postal',$6,20) RETURNING id`, [dom, `${local}@${name}`, local, `Person ${local}`, status, ws])).rows[0].id;
    await db.query(`INSERT INTO warmnet_mailboxes (mailbox_id, state) VALUES ($1,'released')`, [id]);
    return id;
  };
  // Six inboxes. p1 (Paused) has already sent, so it is valuable and stays. Of the never-sent ones the Active ones fill the remaining slots first.
  const p1 = await mk("p1", "Paused"), p2 = await mk("p2", "Paused");
  const a = [await mk("a1", "Active"), await mk("a2", "Active"), await mk("a3", "Active"), await mk("a4", "Active")];
  await db.query(`UPDATE mailboxes SET last_sent_at = NOW() WHERE id = $1`, [p1]);
  const hideIds = [p2, a[3]];
  const H0 = hideIds[0], H1 = hideIds[1];
  const mine = (rows) => rows.filter((r) => r.domain_id === dom);

  console.log("[1] choosing what to hide");
  let plan;
  await check("a domain with 6 inboxes hides 2 that never sent, and keeps the one that did", async () => {
    plan = mine(await blacked.plan());
    assert.deepEqual(plan.map((r) => r.id).sort(), hideIds.slice().sort());
    assert(!plan.some((r) => r.id === p1));
  });
  await check("a domain with more than 4 inboxes that all sent is left alone", async () => {
    const busy = (await db.query(`INSERT INTO domains (domain, registrar, dns_provider, provider, status, workspace_id) VALUES ($1,'Porkbun','Porkbun','Postal','Verified',$2) RETURNING id`, [`busy${stamp}.example`, ws])).rows[0].id;
    for (const l of ["b1", "b2", "b3", "b4", "b5"]) await db.query(`INSERT INTO mailboxes (domain_id, email, local_part, provider, workspace_id, last_sent_at) VALUES ($1,$2,$3,'postal',$4,NOW())`, [busy, `${l}@busy${stamp}.example`, l, ws]);
    assert.equal((await blacked.plan()).filter((r) => r.domain_id === busy).length, 0);
  });
  await check("a campaign send or an outbound message also counts as having sent", async () => {
    const d = (await db.query(`INSERT INTO domains (domain, registrar, dns_provider, provider, status, workspace_id) VALUES ($1,'Porkbun','Porkbun','Postal','Verified',$2) RETURNING id`, [`msg${stamp}.example`, ws])).rows[0].id;
    const ids = [];
    for (const l of ["m1", "m2", "m3", "m4", "m5"]) ids.push((await db.query(`INSERT INTO mailboxes (domain_id, email, local_part, provider, workspace_id) VALUES ($1,$2,$3,'postal',$4) RETURNING id`, [d, `${l}@msg${stamp}.example`, l, ws])).rows[0].id);
    await db.query(`INSERT INTO messages (workspace_id, mailbox_id, thread_id, direction, from_address, to_address) VALUES ($1,$2,'t1','outbound','a@b.c','d@e.f')`, [ws, ids[0]]);
    const hidden = (await blacked.plan()).filter((r) => r.domain_id === d).map((r) => r.id);
    assert.equal(hidden.length, 1);
    assert(!hidden.includes(ids[0]));
  });
  await check("a domain already at the cap hides nothing", async () => {
    const small = (await db.query(`INSERT INTO domains (domain, registrar, dns_provider, provider, status, workspace_id) VALUES ($1,'Porkbun','Porkbun','Postal','Verified',$2) RETURNING id`, [`small${stamp}.example`, ws])).rows[0].id;
    for (const l of ["x1", "x2", "x3", "x4"]) await db.query(`INSERT INTO mailboxes (domain_id, email, local_part, provider, workspace_id) VALUES ($1,$2,$3,'postal',$4)`, [small, `${l}@small${stamp}.example`, l, ws]);
    assert.equal((await blacked.plan()).filter((r) => r.domain_id === small).length, 0);
  });

  console.log("[2] hiding them");
  let previous;
  await check("they are flagged, marked deleted and their warm-up is paused", async () => {
    const out = await blacked.hide(plan.map((r) => r.id));
    previous = out.previous;
    assert.equal(out.hidden, 2);
    const r = (await db.query(`SELECT m.is_deleted, m.is_blacked, wm.state FROM mailboxes m JOIN warmnet_mailboxes wm ON wm.mailbox_id = m.id WHERE m.id = ANY($1)`, [hideIds])).rows;
    assert(r.every((x) => x.is_deleted && x.is_blacked && x.state === "paused"));
  });
  await check("the mailbox list shows only the 4 kept ones", async () => {
    const out = await mailboxService.listMailboxes({ workspaceId: ws, domainId: dom, limit: 100 });
    assert.equal(out.pagination?.total ?? out.total ?? out.items?.length ?? out.data?.length, 4);
  });
  await check("the Deliverability overview does not count them", async () => {
    const warmnet = require(`${BE}/services/warmnet.service`);
    const o = await warmnet.overview();
    const visible = Number((await db.query(`SELECT COUNT(*) AS n FROM warmnet_mailboxes wm JOIN mailboxes m ON m.id = wm.mailbox_id AND m.is_deleted = FALSE`)).rows[0].n);
    assert.equal(o.mailboxTotal, visible);
    const hiddenPaused = Number((await db.query(`SELECT COUNT(*) AS n FROM warmnet_mailboxes wm JOIN mailboxes m ON m.id = wm.mailbox_id WHERE m.is_blacked AND wm.state = 'paused'`)).rows[0].n);
    assert(hiddenPaused >= 2 && o.mailboxes.paused <= visible);
  });
  await check("hiding twice changes nothing", async () => { assert.equal((await blacked.hide(hideIds)).hidden, 0); });

  console.log("[3] the cap on creating inboxes");
  await check("a domain at 4 inboxes refuses another", async () => {
    await assert.rejects(() => mailboxService.createMailboxes({ domain: name, localParts: ["extra"], workspaceId: ws }), (e) => e.statusCode === 409 && /at most 4/.test(e.message));
  });

  console.log("[4] the backend API");
  const app = express(); app.use(express.json());
  app.use("/api/v1/internal/blacked-mailboxes", require(`${BE}/middlewares/blackedKey.middleware`), require(`${BE}/routes/v1/blacked.routes`));
  const server = http.createServer(app); await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}/api/v1/internal/blacked-mailboxes`;
  const call = (path, { key, method = "GET", body } = {}) => fetch(base + path, { method, headers: { "content-type": "application/json", ...(key ? { "x-blacked-key": key } : {}) }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ status: r.status, json: await r.json() }));
  const { id: keyId, key } = await blacked.createKey("test");
  await check("no key, or a wrong key, looks like a route that does not exist", async () => {
    assert.equal((await call("")).status, 404);
    assert.equal((await call("", { key: "bk_" + "0".repeat(64) })).status, 404);
  });
  await check("the key lists only hidden inboxes", async () => {
    const r = await call(`?workspaceId=${ws}`, { key });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.items.map((x) => x.id).sort(), hideIds.slice().sort());
  });
  await check("a visible inbox cannot be used through the API", async () => {
    assert.equal((await call(`/${a[0]}/send`, { key, method: "POST", body: { to: "x@y.com", subject: "s", body: "b" } })).status, 404);
    assert.equal(sent.length, 0);
  });
  await check("sending validates the request", async () => {
    assert.equal((await call(`/${H0}/send`, { key, method: "POST", body: { to: "not-an-email", subject: "s", body: "b" } })).status, 400);
    assert.equal((await call(`/${H0}/send`, { key, method: "POST", body: { to: "x@y.com", body: "b" } })).status, 400);
  });
  await check("sending works, and is limited per inbox per 24 hours", async () => {
    const ok = { to: "lead@example.com", subject: "Hello", body: "Hi there" };
    assert.equal((await call(`/${H0}/send`, { key, method: "POST", body: ok })).status, 200);
    assert.equal((await call(`/${H0}/send`, { key, method: "POST", body: ok })).status, 200);
    assert.equal((await call(`/${H0}/send`, { key, method: "POST", body: ok })).status, 429);
    assert.equal((await call(`/${H1}/send`, { key, method: "POST", body: ok })).status, 200);
    assert.deepEqual(sent.map((s) => s.from), [`p2@${name}`, `p2@${name}`, `a4@${name}`]);
  });
  await check("a revoked key stops working", async () => {
    await blacked.revokeKey(keyId);
    assert.equal((await call("", { key })).status, 404);
  });
  server.close();

  console.log("[5] undoing it");
  await check("restoring puts the inboxes back exactly as they were", async () => {
    assert.equal(await blacked.restore(previous), 2);
    const r = (await db.query(`SELECT m.is_deleted, m.is_blacked, wm.state FROM mailboxes m JOIN warmnet_mailboxes wm ON wm.mailbox_id = m.id WHERE m.id = ANY($1)`, [hideIds])).rows;
    assert(r.every((x) => !x.is_deleted && !x.is_blacked && x.state === "released"));
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
