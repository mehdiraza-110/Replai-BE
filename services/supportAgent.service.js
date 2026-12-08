const feedback = require("./feedback.service");

// AI Support Agent. A signed-in person chats with it after the guided options did not solve their problem. It answers from
// the product knowledge below and, when it cannot help (or the person asks for a human), opens a support ticket through the
// normal ticket service, so the team sees it in the same dashboard (and Asana) as every other ticket.
// It runs on the PLATFORM's AI keys and is not charged to the customer's workspace quota.

const MAX_MESSAGES = 30; // history the model sees
const MAX_CONTENT = 2000; // per message
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 12; // messages per person per minute
const hits = new Map();

const PROVIDERS = [
  { id: "anthropic", env: ["ANTHROPIC_API_KEY"], model: process.env.SUPPORT_AGENT_ANTHROPIC_MODEL || "claude-sonnet-5-5" },
  { id: "openai", env: ["OPENAI_API_KEY"], model: process.env.SUPPORT_AGENT_OPENAI_MODEL || "gpt-4o" },
  { id: "gemini", env: ["GEMINI_API_KEY", "GOOGLE_API_KEY"], model: process.env.SUPPORT_AGENT_GEMINI_MODEL || "gemini-2.0-flash" },
];

const KNOWLEDGE = `
SendVybe is a sales-outreach platform. Main areas (left menu):
- Dashboard, CRM (Tasks, Deals, Appointments, People, Lead submissions), Leads.
- Cold Email Agent: create campaigns (sequence, leads, schedule), and Email Accounts (connect or buy inboxes and domains; inboxes are warmed up before sending).
- AI SDR Inbox: replies from prospects, AI-drafted answers, meeting booking. Replier: auto-reply agents.
- Sites, Growth Plan Creator, Market Researcher, Offer Creator (AI generated reports and assets).
- Workflows, AI Keys (bring your own OpenAI/Anthropic/Gemini key), Integrations, Event Logs.
- Settings: Profile, Notifications, Security, Workspace (General, Members, Billing, Scheduling, Blocklist, Email Templates, API keys), AI Agents (Brain, Cold Email Agent, AI SDR Agent).
- Help Center and What's New are in the left menu. "My tickets" shows support tickets and their replies.
Common facts:
- New inboxes/domains need DNS to propagate and a warm-up period before campaigns send at full volume. Daily sending limits per inbox apply.
- A campaign does not send if it has no active inbox, no leads, an outside-of-schedule time window, or a paused status.
- AI features need an AI key (own key, or the platform AI if the workspace has it enabled) and count against the plan's AI request limit.
- Plan limits (domains, inboxes, leads, AI requests) and the trial are under Settings > Billing.
- Members and roles are under Settings > Members. Password and sessions are under Settings > Security.
`;

const SYSTEM = `You are the AI Support Agent inside SendVybe. You chat with a signed-in customer whose problem was NOT solved by the guided help options.
${KNOWLEDGE}
How to behave:
- Be brief, friendly and concrete: short paragraphs, numbered steps, name the exact menu or page. Ask one clarifying question at a time when you need more detail.
- Only state things you are sure about from the product facts above. Never invent features, prices, dates, or settings. If you are not sure, say so.
- Never ask for passwords, API keys or card numbers.
- You cannot see the customer's data or change anything in their account.
- Create a support ticket (create_ticket) when ANY of these is true: the person asks for a human or a ticket; you cannot solve the problem after a real attempt; it looks like a bug, outage, billing/refund issue, or needs account access you do not have. Do not keep going in circles: after two unsuccessful attempts, create the ticket.
- When you create a ticket, write a clear title (max 120 chars) and a description that lets a teammate act without asking again: what the person tried, what happens, what they expected, error messages, and anything they said about the page or campaign. Your reply must then tell the person, in one or two sentences, that a support ticket has been created and that the team will reply under "My tickets".
- Reply in the person's language.
Output ONLY a JSON object, no markdown fences: {"reply": "<message to the customer>", "create_ticket": null | {"title": "...", "description": "..."}}`;

const httpError = (message, statusCode, code) => Object.assign(new Error(message), { statusCode, ...(code ? { code } : {}) });

// Tests swap this to run offline: ({system, messages}) => Promise<string>.
let transport = null;
const setTransport = (fn) => { transport = fn; };

function pickProvider() {
  for (const p of PROVIDERS) {
    const key = p.env.map((n) => process.env[n]).find(Boolean);
    if (key) return { ...p, key };
  }
  return null;
}

async function post(url, headers, body) {
  const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(45000) });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload?.error?.message || `AI request failed (${response.status})`);
  return payload;
}

async function callModel(system, messages) {
  if (transport) return transport({ system, messages });
  const p = pickProvider();
  if (!p) throw httpError("AI support is not available right now.", 503, "AI_NOT_CONFIGURED");
  if (p.id === "openai") {
    const r = await post("https://api.openai.com/v1/chat/completions", { Authorization: `Bearer ${p.key}` }, { model: p.model, temperature: 0.3, max_tokens: 900, messages: [{ role: "system", content: system }, ...messages] });
    return r.choices?.[0]?.message?.content;
  }
  if (p.id === "anthropic") {
    const r = await post("https://api.anthropic.com/v1/messages", { "x-api-key": p.key, "anthropic-version": "2023-06-01" }, { model: p.model, max_tokens: 900, temperature: 0.3, system, messages });
    return (r.content || []).filter((b) => b?.type === "text").map((b) => b.text).join("");
  }
  const r = await post(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(p.model)}:generateContent`, { "x-goog-api-key": p.key }, {
    systemInstruction: { parts: [{ text: system }] },
    contents: messages.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] })),
    generationConfig: { temperature: 0.3, maxOutputTokens: 900 },
  });
  return (r.candidates?.[0]?.content?.parts || []).map((x) => x.text || "").join("");
}

function parseOutput(raw) {
  const text = String(raw || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      const j = JSON.parse(text.slice(start, end + 1));
      if (typeof j.reply === "string" && j.reply.trim()) return { reply: j.reply.trim(), ticket: j.create_ticket && typeof j.create_ticket === "object" ? j.create_ticket : null };
    } catch { /* fall through to plain text */ }
  }
  return text ? { reply: text, ticket: null } : null;
}

function cleanMessages(input) {
  if (!Array.isArray(input)) throw httpError("Send the conversation as a list of messages.", 400);
  const out = [];
  for (const m of input.slice(-MAX_MESSAGES)) {
    const role = m && m.role === "assistant" ? "assistant" : m && m.role === "user" ? "user" : null;
    const content = typeof (m && m.content) === "string" ? m.content.trim().slice(0, MAX_CONTENT) : "";
    if (role && content) out.push({ role, content });
  }
  // Providers require the conversation to start with, and end on, a user turn.
  while (out.length && out[0].role !== "user") out.shift();
  if (!out.length || out[out.length - 1].role !== "user") throw httpError("Write a message first.", 400);
  return out;
}

function checkRate(userId) {
  const now = Date.now();
  const recent = (hits.get(userId) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (recent.length >= RATE_MAX) throw httpError("You are sending messages too fast. Please wait a moment.", 429);
  recent.push(now);
  hits.set(userId, recent);
}

const transcript = (messages, topic) =>
  [topic ? `Help topic chosen: ${topic}` : "", "--- Chat with the AI Support Agent ---", ...messages.map((m) => `${m.role === "user" ? "Customer" : "AI agent"}: ${m.content}`)].filter(Boolean).join("\n");

/** Opens the ticket through the ticket service; the Asana task is best-effort, like for tickets from the form. */
async function openTicket(actor, { title, description, pageUrl, messages, topic }) {
  const body = `${String(description || "").trim()}\n\n${transcript(messages, topic)}`.trim().slice(0, 5000);
  const ticket = await feedback.create(actor, { issueName: String(title || "").trim().slice(0, 200) || "Support request from AI Support chat", description: body, pageUrl });
  await feedback.createAsanaTask(actor, ticket.id).catch((e) => console.warn("Support agent Asana task failed:", e.message));
  return { id: ticket.id, ticketNumber: ticket.ticketNumber };
}

const FIRST_NAME_FALLBACK_TITLE = (messages) => {
  const first = messages.find((m) => m.role === "user");
  return `Support chat: ${first ? first.content.replace(/\s+/g, " ").slice(0, 100) : "needs help"}`;
};

/**
 * One chat turn. `escalate` skips the model and files the ticket straight away from the conversation (the "Talk to a person"
 * button, and the fallback when the AI is down), so the customer is never stuck.
 */
async function chat(actor, input = {}) {
  const messages = cleanMessages(input.messages);
  const pageUrl = typeof input.pageUrl === "string" ? input.pageUrl.slice(0, 1000) : null;
  const topic = typeof input.topic === "string" ? input.topic.slice(0, 200) : null;
  checkRate(actor.id);

  if (input.escalate === true) {
    const ticket = await openTicket(actor, { title: FIRST_NAME_FALLBACK_TITLE(messages), description: "The customer asked to talk to the support team.", pageUrl, messages, topic });
    return { reply: `I have created support ticket #${ticket.ticketNumber} for you. The team will reply under "My tickets".`, ticket };
  }

  const system = `${SYSTEM}\nThe customer is ${[actor.first_name, actor.last_name].filter(Boolean).join(" ") || "a customer"} and is on this page: ${pageUrl || "unknown"}.${topic ? ` They started from the help topic: ${topic}.` : ""}`;
  let parsed = null;
  for (let attempt = 0; attempt < 2 && !parsed; attempt += 1) {
    try {
      parsed = parseOutput(await callModel(system, messages));
    } catch (e) {
      console.warn("Support agent model call failed:", e.message);
      if (e.statusCode === 503) break;
    }
  }
  if (!parsed) throw httpError("The AI assistant could not answer right now. You can create a support ticket instead.", 503, "AI_UNAVAILABLE");

  if (!parsed.ticket) return { reply: parsed.reply, ticket: null };
  const ticket = await openTicket(actor, { title: parsed.ticket.title, description: parsed.ticket.description, pageUrl, messages: [...messages, { role: "assistant", content: parsed.reply }], topic });
  return { reply: parsed.reply, ticket };
}

const available = () => Boolean(transport || pickProvider());

module.exports = { chat, available, setTransport };
