// LinkedIn campaigns end to end against an in-process fake Unipile. No network, no real LinkedIn.
// Run from the workspace root:  ./dev-local.sh node scripts/linkedin-test.js
const BE = require("path").resolve(__dirname, "..");
const assert = require("assert");
const http = require("http");
const crypto = require("crypto");

// ---- fake Unipile ----
const fake = { calls: [], people: [], connected: new Set(), replies: {}, fail: null };
const person = (i, distance = "SECOND_DEGREE") => ({ id: `ACo${i}`, public_identifier: `person-${i}`, display_name: `Person ${i} Example`, headline: "Manager", location: "Austin", network_distance: distance });
const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const url = new URL(req.url, "http://x");
    const body = raw ? JSON.parse(raw) : undefined;
    const path = url.pathname.replace(/^\/v2/, "");
    fake.calls.push({ method: req.method, path, body });
    const send = (code, data) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(data)); };
    if (path === "/auth/link") return send(200, { object: "HostedAuthLink", link: "https://example.invalid/auth" });
    if (/^\/accounts\//.test(path)) return send(200, req.method === "DELETE" ? { success: true } : { provider: "linkedin", name: "Dev Person", status: "running", created_at: new Date().toISOString() });
    if (path.endsWith("/linkedin/search/people")) return send(200, { data: url.searchParams.get("cursor") ? [person(4)] : [person(1), person(2), person(3, "FIRST_DEGREE")], next_cursor: url.searchParams.get("cursor") ? undefined : "next", total_count: 4 });
    if (path.endsWith("/users/me/relation-requests")) {
      if (fake.fail) { const f = fake.fail; fake.fail = null; return send(f.status, { type: f.type, detail: f.detail }); }
      return send(201, { object: "RelationRequest", id: "inv", type: "sent" });
    }
    const profile = path.match(/\/users\/([^/]+)$/);
    if (profile) {
      const key = decodeURIComponent(profile[1]);
      const id = key.startsWith("ACo") ? key : `ACo-${key}`;
      return send(200, { id, public_identifier: key.startsWith("ACo") ? `person-${key.slice(3)}` : key, display_name: "Jane Doe", specifics: { network_distance: fake.connected.has(id) ? "FIRST_DEGREE" : "SECOND_DEGREE" } });
    }
    if (path.endsWith("/chats/send")) return send(200, { object: "ChatStarted", chat_id: `chat-${body.users_ids}`, message_id: "m" });
    const chat = path.match(/\/chats\/([^/]+)\/messages$/);
    if (chat) return send(200, { data: fake.replies[chat[1]] || [] });
    if (path.endsWith("/messages/send")) return send(200, { object: "MessageSent", message_id: "m" });
    return send(404, { type: "not_found", detail: "Unknown" });
  });
});

let pass = 0, fail = 0;
const check = async (name, fn) => { try { await fn(); pass++; console.log("  PASS", name); } catch (e) { fail++; console.log("  FAIL", name, "->", e.message); } };

(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  Object.assign(process.env, { UNIPILE_API_URL: `http://127.0.0.1:${server.address().port}`, UNIPILE_API_KEY: "test-key", UNIPILE_WEBHOOK_SECRET: "whsec", LINKEDIN_DAILY_INVITES: "20", LINKEDIN_WEEKLY_INVITES: "80" });
  const db = require(`${BE}/config/db.config`);
  const linkedin = require(`${BE}/services/linkedin/linkedin.service`);
  const engine = require(`${BE}/services/linkedin/engine`);
  const campaigns = require(`${BE}/services/campaign.service`);
  const suppression = require(`${BE}/services/suppression.service`);

  const stamp = Date.now();
  const ws = (await db.query(`INSERT INTO workspaces (name, slug) VALUES ($1, $2) RETURNING id`, [`LinkedIn ${stamp}`, `li-${stamp}`])).rows[0].id;
  const user = (await db.query(`SELECT id FROM users ORDER BY id LIMIT 1`)).rows[0].id;
  const settings = (over = {}) => ({ note: "Hi {{firstName}}", messages: [{ body: "Thanks for connecting, {{firstName}}", delayDays: 0 }, { body: "Following up", delayDays: 2 }], days: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"], windowStart: "00:00", windowEnd: "23:59", timezone: "UTC", ...over });
  const base = new Date(new Date().setUTCHours(12, 0, 0, 0));
  let clock = 0;
  // Each step is a new moment, past the spacing between actions.
  const step = async (hours = 0.5) => { clock += hours; await db.query(`UPDATE linkedin_accounts SET next_action_at = NULL WHERE workspace_id = $1`, [ws]); await engine.tick(new Date(base.getTime() + clock * 3600_000)); };
  const leadsOf = async (id) => (await db.query(`SELECT * FROM campaign_linkedin_leads WHERE campaign_id = $1 ORDER BY id`, [id])).rows;
  const sent = (suffix) => fake.calls.filter((c) => c.method === "POST" && c.path.endsWith(suffix));
  const make = (name, extra) => campaigns.createCampaign({ name, workspaceId: ws, createdBy: user, channels: { email: false, linkedin: true }, ...extra });
  // Other accounts' live campaigns in this local database must not take part.
  await db.query(`UPDATE campaigns SET linkedin_status = 'stopped' WHERE linkedin_enabled`);

  await check("a campaign cannot use LinkedIn before the person connects it", async () => {
    await assert.rejects(make("x", { linkedin: settings({ search: { title: "Manager" } }) }), /Connect your LinkedIn/);
  });
  await check("sign-in: the link carries a state, and only its owner can finish it", async () => {
    assert.match((await linkedin.connect(ws, user)).url, /^https:/);
    const state = fake.calls.find((c) => c.path === "/auth/link").body.state;
    await assert.rejects(linkedin.completeConnect(ws, user, { state: "nope", accountId: "acc_x1" }), /expired/);
    const status = await linkedin.completeConnect(ws, user, { state, accountId: `acc_${stamp}` });
    assert.equal(status.connected, true);
  });

  let id;
  await check("search campaign: finds people, skips existing connections, invites one per turn with a note", async () => {
    id = (await make("Search", { linkedin: settings({ search: { title: "Manager", maxLeads: 3 } }) })).id;
    await step();
    assert.deepEqual((await leadsOf(id)).map((l) => l.provider_user_id), ["ACo1", "ACo2"]);
    await step();
    assert.equal(sent("relation-requests").length, 1);
    assert.equal(sent("relation-requests")[0].body.message, "Hi Person");
    await step();
    await step();
    await step();
    assert.deepEqual((await leadsOf(id)).map((l) => l.status), ["invited", "invited", "invited"]);
    assert.equal(sent("relation-requests").length, 3);
  });
  await check("no follow-up until the invitation is accepted", async () => {
    await step();
    assert.equal(sent("chats/send").length, 0);
  });
  await check("accepted invitation gets the first message; a reply stops the rest", async () => {
    await engine.handleEvent({ type: "relation.new", account_id: `acc_${stamp}`, payload: { user: { id: "ACo1" } } }, new Date(base.getTime() + clock * 3600_000));
    await step();
    assert.equal(sent("chats/send").length, 1);
    assert.equal(sent("chats/send")[0].body.text, "Thanks for connecting, Person");
    fake.replies["chat-ACo1"] = [{ is_sender: false, text: "Sure, tell me more", timestamp: new Date().toISOString() }];
    await step(72);
    const lead = (await leadsOf(id))[0];
    assert.equal(lead.status, "replied");
    assert.equal(lead.last_reply, "Sure, tell me more");
    assert.equal(sent("messages/send").length, 0);
  });
  await check("a reply webhook is recorded against the right person", async () => {
    await engine.handleEvent({ type: "message.new", account_id: `acc_${stamp}`, payload: { is_sender: false, sender_id: "ACo2", chat_id: "c2", text: "Not now" } });
    assert.equal((await leadsOf(id))[1].status, "replied");
  });
  await check("acceptance is also found without the webhook", async () => {
    fake.connected.add("ACo4");
    await step(9);
    await step();
    const lead = (await leadsOf(id)).find((l) => l.provider_user_id === "ACo4");
    assert.ok(["connected", "completed"].includes(lead.status), lead.status);
  });

  await check("imported leads are matched by profile link; an email opt-out stops them", async () => {
    await db.query(`UPDATE campaigns SET linkedin_status = 'stopped' WHERE id = $1`, [id]);
    const before = sent("relation-requests").length;
    const c = await make("Imported", { linkedin: settings(), leads: [
      { email: `a${stamp}@example.test`, firstName: "Ann", raw: { "LinkedIn URL": "https://www.linkedin.com/in/ann-a/" } },
      { email: `b${stamp}@example.test`, firstName: "Bob", raw: { profile: "linkedin.com/in/bob-b?x=1" } },
      { email: `c${stamp}@example.test`, firstName: "Cat" },
    ] });
    await suppression.addSuppression({ email: `b${stamp}@example.test`, reason: "unsubscribed", source: "manual", workspaceId: ws });
    await step();
    await step();
    const rows = await leadsOf(c.id);
    assert.deepEqual(rows.map((r) => [r.public_identifier, r.status]), [["ann-a", "invited"], ["bob-b", "skipped"]]);
    assert.equal(sent("relation-requests").length, before + 1);
    await linkedin.act(c.id, ws, "stop");
  });

  await check("the daily invitation limit holds", async () => {
    process.env.LINKEDIN_DAILY_INVITES = "0";
    const c = await make("Capped", { linkedin: settings(), leads: [{ email: `d${stamp}@example.test`, raw: { u: "https://linkedin.com/in/dee-d" } }] });
    const before = sent("relation-requests").length;
    await step();
    assert.equal(sent("relation-requests").length, before);
    process.env.LINKEDIN_DAILY_INVITES = "20";
    fake.fail = { status: 403, type: "provider/usage_limit_reached", detail: "You have reached the limit for relation requests." };
    await step();
    assert.equal((await leadsOf(c.id))[0].status, "queued");
    const account = (await db.query(`SELECT next_action_at FROM linkedin_accounts WHERE workspace_id = $1`, [ws])).rows[0];
    assert.ok(new Date(account.next_action_at) - base > 12 * 3600_000, "account is left alone after LinkedIn refuses");
    await linkedin.act(c.id, ws, "stop");
  });

  await check("outside working hours nothing happens", async () => {
    // A one-hour window well away from the moment the next step runs at.
    const hour = (new Date(base.getTime() + (clock + 0.5) * 3600_000).getUTCHours() + 6) % 23;
    const c = await make("Night", { linkedin: settings({ windowStart: `${String(hour).padStart(2, "0")}:00`, windowEnd: `${String(hour + 1).padStart(2, "0")}:00`, search: { title: "x" } }) });
    const before = fake.calls.length;
    await step();
    assert.equal(fake.calls.length, before);
    await linkedin.act(c.id, ws, "stop");
  });

  await check("webhook signatures: right one accepted, wrong or stale refused", () => {
    const now = Date.now(), t = Math.floor(now / 1000), body = Buffer.from('{"a":1}');
    const sign = (ts) => `t=${ts},v0=${crypto.createHmac("sha256", "whsec").update(`${ts}.`).update(body).digest("hex")}`;
    assert.equal(engine.verifySignature(body, sign(t), now), true);
    assert.equal(engine.verifySignature(body, `t=${t},v0=${"0".repeat(64)}`, now), false);
    assert.equal(engine.verifySignature(body, sign(t - 3600), now), false);
  });

  await check("disconnecting removes the account upstream and pauses its campaigns", async () => {
    const c = await make("Pause me", { linkedin: settings({ search: { title: "x" } }) });
    const status = await linkedin.disconnect(ws, user);
    assert.equal(status.connected, false);
    assert.ok(fake.calls.some((x) => x.method === "DELETE" && x.path === `/accounts/acc_${stamp}`));
    assert.equal((await linkedin.summary(c.id, ws)).status, "paused");
    await assert.rejects(linkedin.act(c.id, ws, "resume"), /disconnected/);
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  server.close();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
