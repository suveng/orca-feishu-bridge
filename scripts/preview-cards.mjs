#!/usr/bin/env node
/**
 * preview-cards.mjs — send THREE candidate reply-card styles (A/B/C) to the
 * owner's Feishu chat so he can pick one. Standalone: Node ESM + fetch, no
 * dependencies, does NOT touch the bridge's rendering code.
 *
 * Re-run:
 *   node scripts/preview-cards.mjs            # send all three cards
 *   node scripts/preview-cards.mjs --dry-run  # print the card JSON, send nothing
 *   node scripts/preview-cards.mjs --no-intro # skip the intro text (re-runs)
 *   node scripts/preview-cards.mjs --env /path/to/.env
 *
 * Credentials come from the same `.env` the bridge uses (FEISHU_APP_ID /
 * FEISHU_APP_SECRET / FEISHU_DOMAIN / FEISHU_NOTIFY_CHAT_ID). Search order:
 * --env flag, $BRIDGE_ENV_FILE, ./.env, <repo>/.env, ~/github/orca-feishu-bridge/.env.
 * Secrets are never printed.
 *
 * Target chat: FEISHU_NOTIFY_CHAT_ID; if absent, the single `p2p:` binding in
 * `.bridge-state.json` (next to the .env). Anything ambiguous fails loudly —
 * this script never guesses a different chat.
 *
 * If Feishu rejects a component, the style is retried with a minimal degraded
 * variant and the log says exactly what was dropped.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");

// ---------------------------------------------------------------------------
// CLI / env loading
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { dryRun: false, noIntro: false, envFile: undefined };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--dry-run") args.dryRun = true;
    else if (argv[i] === "--no-intro") args.noIntro = true;
    else if (argv[i] === "--env") args.envFile = argv[++i];
    else if (argv[i] === "--help" || argv[i] === "-h") {
      console.log("usage: node scripts/preview-cards.mjs [--dry-run] [--no-intro] [--env <path>]");
      process.exit(0);
    } else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return args;
}

/** Minimal KEY=VALUE parser: `export ` prefix, quotes, full-line comments. */
function parseEnvFile(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if (value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\(["\\])/g, "$1");
    } else if (value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    out[m[1]] = value;
  }
  return out;
}

function findEnvFile(explicit) {
  const candidates = [
    explicit,
    process.env.BRIDGE_ENV_FILE,
    join(process.cwd(), ".env"),
    join(REPO_ROOT, ".env"),
    join(homedir(), "github", "orca-feishu-bridge", ".env"),
  ].filter(Boolean);
  for (const path of candidates) {
    if (existsSync(path)) return resolve(path);
  }
  throw new Error(
    `no .env found (looked at: ${candidates.join(", ")}). Pass --env <path> or set BRIDGE_ENV_FILE.`,
  );
}

/**
 * The chat to send to: FEISHU_NOTIFY_CHAT_ID, else the unique p2p session
 * binding in .bridge-state.json. Never guess: 0 or >1 candidates = hard fail.
 */
function resolveChatId(env, envFile) {
  const fromEnv = env.FEISHU_NOTIFY_CHAT_ID?.trim();
  if (fromEnv) return { chatId: fromEnv, source: "FEISHU_NOTIFY_CHAT_ID" };

  const stateFile = process.env.BRIDGE_STATE_FILE || join(dirname(envFile), ".bridge-state.json");
  if (!existsSync(stateFile)) {
    throw new Error(
      `FEISHU_NOTIFY_CHAT_ID is unset and no state file at ${stateFile}; refusing to guess a chat.`,
    );
  }
  let state;
  try {
    state = JSON.parse(readFileSync(stateFile, "utf8"));
  } catch (err) {
    throw new Error(`cannot parse ${stateFile}: ${err.message}`);
  }
  const p2p = Object.keys(state.session_bindings ?? {}).filter((k) => k.startsWith("p2p:"));
  if (p2p.length !== 1) {
    throw new Error(
      `FEISHU_NOTIFY_CHAT_ID is unset and ${stateFile} has ${p2p.length} p2p session bindings ` +
        `(${p2p.join(", ") || "none"}); set FEISHU_NOTIFY_CHAT_ID explicitly — refusing to guess.`,
    );
  }
  return { chatId: p2p[0].slice("p2p:".length), source: `.bridge-state.json session_bindings` };
}

// ---------------------------------------------------------------------------
// Feishu OpenAPI (plain fetch; token never logged)
// ---------------------------------------------------------------------------

function apiBase(env) {
  return env.FEISHU_DOMAIN?.trim().toLowerCase() === "lark"
    ? "https://open.larksuite.com"
    : "https://open.feishu.cn";
}

async function getTenantToken(base, appId, appSecret) {
  const res = await fetch(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  });
  const body = await res.json();
  if (body.code !== 0 || !body.tenant_access_token) {
    throw new Error(`tenant_access_token failed: code=${body.code} msg=${body.msg}`);
  }
  return body.tenant_access_token;
}

async function sendCard(base, token, chatId, card) {
  const res = await fetch(`${base}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      receive_id: chatId,
      msg_type: "interactive",
      content: JSON.stringify(card),
    }),
  });
  const body = await res.json();
  if (body.code !== 0) return { ok: false, code: body.code, msg: body.msg };
  return { ok: true, messageId: body.data?.message_id };
}

async function sendText(base, token, chatId, text) {
  const res = await fetch(`${base}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      receive_id: chatId,
      msg_type: "text",
      content: JSON.stringify({ text }),
    }),
  });
  const body = await res.json();
  if (body.code !== 0) throw new Error(`intro text failed: code=${body.code} msg=${body.msg}`);
  return body.data?.message_id;
}

// ---------------------------------------------------------------------------
// Shared sample content — identical in all three cards, only styling differs
// ---------------------------------------------------------------------------

const STEPS = [
  { tool: "bash", detail: 'rg -n "buildCard" src/' },
  { tool: "read", detail: "src/card.ts" },
  { tool: "edit", detail: "src/card.ts (+12 −4)" },
  { tool: "bash", detail: "npm test" },
  { tool: "read", detail: "test/card.test.mjs" },
  { tool: "bash", detail: "node --test test/card.test.mjs" },
  { tool: "edit", detail: "src/markdown.ts (+3 −1)" },
  { tool: "bash", detail: "tsc --noEmit" },
  { tool: "read", detail: "src/feishu.ts" },
];

const STEP_COUNT = STEPS.length; // 9
const ELAPSED = "12.4s";
const MODEL = "Qwen4 Max (DevPilot)";
const SESSION_TITLE = "Home";
const BOT_NAME = "gh";

/** Numbered list with inline-code tool names (styles A and C). */
const STEPS_MARKDOWN = STEPS.map((s, i) => `${i + 1}. \`${s.tool}\` · ${s.detail}`).join("\n");

/** Terminal-log code fence (style B). Same 9 steps, same order. */
const STEPS_LOG = [
  "```text",
  ...STEPS.map((s) => (s.tool === "bash" ? `$ ${s.detail}` : `→ ${s.tool.padEnd(4)} ${s.detail}`)),
  "```",
].join("\n");

const ANSWER_PROSE =
  "**已修复：表格前的空行不再被吞掉。**\n" +
  "`sanitizeCardMarkdown` 现在保留块级元素之间的空行，卡片里的表格和代码块都能正常渲染。";

const ANSWER_TABLE =
  "| 检查项 | 修改前 | 修改后 |\n| --- | --- | --- |\n| 表格 | 断行 | 正常 |\n| 代码块 | 溢出 | 自适应 |\n| 空行 | 丢失 | 保留 |";

const ANSWER_MARKDOWN = `${ANSWER_PROSE}\n\n${ANSWER_TABLE}`;

const FOOTER_TEXT = `用时 ${ELAPSED} · 模型 ${MODEL} · 会话 ${SESSION_TITLE} · ${STEP_COUNT} 步`;

const BASE_CONFIG = { wide_screen_mode: true, update_multi: true };

function md(content, extra = {}) {
  return { tag: "markdown", content, ...extra };
}

/** Collapsed-by-default panel; `deco` adds border/background/icon chrome. */
function stepsPanel(title, inner, deco = true) {
  const panel = {
    tag: "collapsible_panel",
    expanded: false,
    header: {
      title: { tag: "plain_text", content: title },
      vertical_align: "center",
      padding: "4px 0px 4px 8px",
    },
    vertical_spacing: "8px",
    padding: "8px 8px 8px 8px",
    elements: [inner],
  };
  if (deco) {
    panel.border = { color: "grey-200", corner_radius: "6px" };
    panel.header.background_color = "grey-50";
    panel.header.icon = { tag: "standard_icon", token: "down-small-ccm_outlined", color: "grey" };
    panel.header.icon_position = "right";
    panel.header.icon_expanded_angle = -180;
  }
  return panel;
}

// ---------------------------------------------------------------------------
// Style A — 干净应用风: thin green status header, collapsed steps, one answer
// block, grey footer note.
// ---------------------------------------------------------------------------

function buildA() {
  return {
    schema: "2.0",
    config: BASE_CONFIG,
    header: {
      template: "green",
      title: { tag: "plain_text", content: `完成 · ${BOT_NAME} 的回复` },
    },
    body: {
      vertical_spacing: "12px",
      elements: [
        stepsPanel(`执行过程 · ${STEP_COUNT} 步`, md(STEPS_MARKDOWN)),
        md(ANSWER_MARKDOWN),
        { tag: "hr" },
        // schema 2.0 dropped the 1.0 `note` tag (200861): notation-size grey markdown instead.
        md(`<font color='grey'>${FOOTER_TEXT}</font>`, { text_size: "notation" }),
      ],
    },
  };
}

/** A degraded: panel without border/background/icon chrome. */
function buildADegraded() {
  const card = buildA();
  card.body.elements[0] = stepsPanel(`执行过程 · ${STEP_COUNT} 步`, md(STEPS_MARKDOWN), false);
  return card;
}

// ---------------------------------------------------------------------------
// Style B — 编辑器风: bot name + status pills in header, terminal-log steps
// collapsed, answer in a left-accent pane (thin blue bar + tinted column),
// footer as a 2-column row.
// ---------------------------------------------------------------------------

function buildB() {
  return {
    schema: "2.0",
    config: BASE_CONFIG,
    header: {
      template: "grey",
      title: { tag: "plain_text", content: BOT_NAME },
      text_tag_list: [
        { tag: "text_tag", text: { tag: "plain_text", content: "完成" }, color: "green" },
        { tag: "text_tag", text: { tag: "plain_text", content: ELAPSED }, color: "neutral" },
      ],
    },
    body: {
      vertical_spacing: "12px",
      elements: [
        stepsPanel(`执行日志 · ${STEP_COUNT} 步`, md(STEPS_LOG)),
        {
          tag: "column_set",
          flex_mode: "none",
          horizontal_spacing: "0px",
          columns: [
            { tag: "column", width: "16px", background_style: "blue", elements: [] },
            {
              tag: "column",
              width: "weighted",
              weight: 1,
              background_style: "blue-50",
              padding: "8px 12px 8px 12px",
              elements: [md(ANSWER_MARKDOWN)],
            },
          ],
        },
        {
          tag: "column_set",
          flex_mode: "bisect",
          columns: [
            {
              tag: "column",
              width: "weighted",
              weight: 1,
              elements: [md(`<font color='grey'>模型 ${MODEL}<br>会话 ${SESSION_TITLE}</font>`, { text_size: "notation" })],
            },
            {
              tag: "column",
              width: "weighted",
              weight: 1,
              elements: [md(`<font color='grey'>用时 ${ELAPSED}<br>${STEP_COUNT} 步</font>`, { text_size: "notation", text_align: "right" })],
            },
          ],
        },
      ],
    },
  };
}

/** B degraded 1: accent column_set → markdown blockquote (native left bar). */
function buildBQuote() {
  const card = buildB();
  const quoted = ANSWER_PROSE.split("\n").map((l) => `> ${l}`).join("\n");
  card.body.elements[1] = md(`${quoted}\n\n${ANSWER_TABLE}`);
  return card;
}

/** B degraded 2: also drop header text_tag_list (status into the title). */
function buildBPlainHeader() {
  const card = buildBQuote();
  card.header = {
    template: "grey",
    title: { tag: "plain_text", content: `${BOT_NAME} · 完成 · ${ELAPSED}` },
  };
  return card;
}

// ---------------------------------------------------------------------------
// Style C — 极简风: no banner, one bold status line, collapsed steps, plain
// answer, no footer chrome.
// ---------------------------------------------------------------------------

function buildC() {
  return {
    schema: "2.0",
    config: BASE_CONFIG,
    body: {
      vertical_spacing: "12px",
      elements: [
        md(`**✅ 完成 · ${ELAPSED} · ${STEP_COUNT} 步**`),
        stepsPanel("执行过程", md(STEPS_MARKDOWN), false),
        md(ANSWER_MARKDOWN),
      ],
    },
  };
}

/** C degraded: no panel at all — steps as a plain markdown list. */
function buildCDegraded() {
  const card = buildC();
  card.body.elements[1] = md(`**执行过程**\n${STEPS_MARKDOWN}`);
  return card;
}

// ---------------------------------------------------------------------------
// Send with minimal degradation on rejection
// ---------------------------------------------------------------------------

const STYLES = [
  { letter: "A", name: "干净应用风", variants: [
    { label: "full", build: buildA },
    { label: "panel without border/background/icon", build: buildADegraded },
  ] },
  { letter: "B", name: "编辑器风", variants: [
    { label: "full", build: buildB },
    { label: "accent column_set → blockquote", build: buildBQuote },
    { label: "also header text_tag_list → plain title", build: buildBPlainHeader },
  ] },
  { letter: "C", name: "极简风", variants: [
    { label: "full", build: buildC },
    { label: "collapsible_panel → plain markdown list", build: buildCDegraded },
  ] },
];

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const envFile = findEnvFile(args.envFile);
  const env = parseEnvFile(readFileSync(envFile, "utf8"));
  for (const key of ["FEISHU_APP_ID", "FEISHU_APP_SECRET"]) {
    if (!env[key]?.trim()) throw new Error(`${key} missing in ${envFile}`);
  }
  const { chatId, source } = resolveChatId(env, envFile);
  const base = apiBase(env);
  console.log(`env:   ${envFile}`);
  console.log(`chat:  ${chatId} (from ${source})`);
  console.log(`api:   ${base}`);

  if (args.dryRun) {
    for (const style of STYLES) {
      console.log(`\n--- style ${style.letter} (${style.name}) ---`);
      console.log(JSON.stringify(style.variants[0].build(), null, 2));
    }
    return;
  }

  const token = await getTenantToken(base, env.FEISHU_APP_ID.trim(), env.FEISHU_APP_SECRET.trim());
  console.log("token: ok (not printed)");

  if (!args.noIntro) {
    const introId = await sendText(
      base,
      token,
      chatId,
      "🎨 卡片样式预览：接下来三条内容完全相同，仅样式不同 —— A 干净应用风 / B 编辑器风 / C 极简风。看完请回复 A / B / C。",
    );
    console.log(`intro: ${introId}`);
  }

  const results = [];
  for (const style of STYLES) {
    let sent = false;
    for (const variant of style.variants) {
      const card = variant.build();
      const res = await sendCard(base, token, chatId, card);
      if (res.ok) {
        const dropped = variant.label === "full" ? "" : ` [degraded: ${variant.label}]`;
        console.log(`card ${style.letter} (${style.name}): message_id=${res.messageId}${dropped}`);
        results.push({ letter: style.letter, messageId: res.messageId, variant: variant.label });
        sent = true;
        break;
      }
      console.error(`card ${style.letter} variant "${variant.label}" rejected: code=${res.code} msg=${res.msg}`);
    }
    if (!sent) throw new Error(`style ${style.letter}: every variant was rejected; see errors above`);
  }

  console.log("\nsummary:");
  for (const r of results) console.log(`  ${r.letter}: ${r.messageId} (${r.variant})`);
}

main().catch((err) => {
  console.error(`FAILED: ${err.message}`);
  process.exit(1);
});