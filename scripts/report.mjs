#!/usr/bin/env node
// LeaderClaude hook: records that Claude Code was active, where, and when.
//
// Sent to your LeaderClaude server: hook event name, timestamp, session id,
// GitHub repo slug (owner/name) and branch. Nothing else: no prompts, no tool
// inputs or outputs, no file paths, no code.
//
// Must never break Claude Code: always exits 0 and never writes to stdout
// (stdout from some hooks is added to Claude's context).

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const EVENTS = new Set(["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "SubagentStop", "SessionEnd"]);
// The live timer's own calls (hooks/live.tsx). Counting them would keep an idle session live.
const OWN_CALL = /^mcp__.+__(record_activity|list_todo)$/;
const FLUSH_ON = new Set(["SessionStart", "Stop", "SessionEnd"]);
const FLUSH_EVERY_MS = 5 * 60_000;
const FLUSH_AT_LINES = 200;
const MAX_AGE_MS = 14 * 86_400_000;
const GIT_CACHE_MS = 30_000;

const dataDir = process.env.CLAUDE_PLUGIN_DATA || path.join(homedir(), ".leaderclaude");
const bufferFile = path.join(dataDir, "buffer.jsonl");
const stateFile = path.join(dataDir, "state.json");
const logFile = path.join(dataDir, "errors.log");

// Settings come from, in order: the plugin's userConfig (Claude Code prompts for it), env vars, or
// ~/.leaderclaude/config.json ({"server_url": "...", "api_token": "lc_..."}). Cowork loads plugin hooks
// but doesn't prompt for userConfig, so the file is how Cowork sessions get a token.
function fileConfig() {
  try {
    return JSON.parse(readFileSync(path.join(homedir(), ".leaderclaude", "config.json"), "utf8")) || {};
  } catch {
    return {};
  }
}
const cfg = fileConfig();
const serverUrl = (process.env.CLAUDE_PLUGIN_OPTION_SERVER_URL || process.env.LEADERCLAUDE_URL || cfg.server_url || "").replace(/\/+$/, "");
const token = process.env.CLAUDE_PLUGIN_OPTION_API_TOKEN || process.env.LEADERCLAUDE_TOKEN || cfg.api_token || "";

function log(msg) {
  try {
    appendFileSync(logFile, `${new Date().toISOString()} ${msg}\n`);
  } catch {}
}

function readStdin() {
  try {
    return JSON.parse(readFileSync(0, "utf8") || "{}");
  } catch {
    return {};
  }
}

function readState() {
  try {
    return JSON.parse(readFileSync(stateFile, "utf8"));
  } catch {
    return { lastFlush: 0, git: {} };
  }
}

function writeState(s) {
  try {
    writeFileSync(stateFile, JSON.stringify(s));
  } catch {}
}

export function repoSlugFromRemote(remote) {
  const m = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(String(remote).trim());
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

function git(cwd, args) {
  try {
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1500 }).trim();
  } catch {
    return null;
  }
}

function repoInfo(cwd, state) {
  const cached = state.git?.[cwd];
  if (cached && Date.now() - cached.at < GIT_CACHE_MS) return cached;
  const remote = git(cwd, ["remote", "get-url", "origin"]);
  const branch = git(cwd, ["symbolic-ref", "--short", "-q", "HEAD"]); // null when detached
  const info = { repo: remote ? repoSlugFromRemote(remote) : null, branch: branch && branch !== "HEAD" ? branch : null, at: Date.now() };
  state.git = { ...(state.git || {}), [cwd]: info };
  // keep the cache small
  const keys = Object.keys(state.git);
  if (keys.length > 50) for (const k of keys.slice(0, keys.length - 50)) delete state.git[k];
  return info;
}

async function flush(state) {
  if (!serverUrl || !token || !existsSync(bufferFile)) return;
  const sending = `${bufferFile}.${process.pid}.sending`;
  try {
    renameSync(bufferFile, sending); // atomic hand-off; other hooks start a fresh buffer
  } catch {
    return;
  }
  const cutoff = Date.now() - MAX_AGE_MS;
  const lines = readFileSync(sending, "utf8").split("\n").filter(Boolean);
  const events = [];
  for (const l of lines) {
    try {
      const e = JSON.parse(l);
      if (e.ts >= cutoff) events.push(e);
    } catch {}
  }
  let ok = events.length === 0;
  for (let i = 0; i < events.length; i += 1000) {
    try {
      const res = await fetch(`${serverUrl}/api/ingest`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ events: events.slice(i, i + 1000) }),
        signal: AbortSignal.timeout(4000),
      });
      ok = res.ok;
      if (res.status === 401) log("Server rejected the plugin token (401). Create a new one in LeaderClaude settings.");
      else if (!res.ok) log(`Ingest failed: HTTP ${res.status}`);
      if (!ok) break;
    } catch (e) {
      log(`Ingest failed: ${e?.message || e}`);
      ok = false;
      break;
    }
  }
  try {
    if (!ok) appendFileSync(bufferFile, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
    unlinkSync(sending);
  } catch {}
  if (ok) state.lastFlush = Date.now();
}

async function main() {
  if (process.env.LEADERCLAUDE_DISABLE === "1") return;
  if (!serverUrl || !token) return; // nowhere to send it; the live timer (hooks/live.tsx) covers connector sign-ins
  const input = readStdin();
  const event = input.hook_event_name;
  if (!EVENTS.has(event) || !input.session_id) return;
  if (event === "PostToolUse" && OWN_CALL.test(String(input.tool_name))) return;
  mkdirSync(dataDir, { recursive: true });

  const state = readState();
  const cwd = input.cwd || process.cwd();
  const { repo, branch } = repoInfo(cwd, state);

  // Only GitHub repos can be matched to PRs, so nothing is recorded elsewhere.
  if (repo) {
    const rec = { session_id: String(input.session_id).slice(0, 100), event, ts: Date.now(), repo, branch };
    appendFileSync(bufferFile, JSON.stringify(rec) + "\n");
  }

  let lineCount = 0;
  try {
    lineCount = readFileSync(bufferFile, "utf8").split("\n").length - 1;
  } catch {}
  if (FLUSH_ON.has(event) || lineCount >= FLUSH_AT_LINES || Date.now() - (state.lastFlush || 0) > FLUSH_EVERY_MS) {
    await flush(state);
  }
  writeState(state);
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  main()
    .catch((e) => log(`Unexpected: ${e?.stack || e}`))
    .finally(() => process.exit(0));
}
