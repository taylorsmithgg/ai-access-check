#!/usr/bin/env node
/**
 * AI Access Check - GitHub Action entrypoint.
 *
 * Audits one domain with the Crawl Census scan API and fails the job when AI
 * access regresses. Hand written, no bundler: only Node built-ins and global
 * fetch, so it runs unchanged on the node20 and node24 action runtimes.
 */

import { appendFileSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import process from "node:process";

const API_URL = "https://crawlcensus.com/api/v1/scan";
const REPORT_BASE = "https://crawlcensus.com/site/";
const METHODOLOGY_URL = "https://crawlcensus.com/methodology";
const USER_AGENT =
  process.env.AI_ACCESS_CHECK_SELF_TEST === "true"
    ? "ai-access-check-self-test (+https://crawlcensus.com)"
    : "ai-access-check (+https://crawlcensus.com)";
const COMMENT_MARKER = "<!-- ai-access-check -->";

const ATTEMPTS = 3;
const BACKOFF_MS = [2000, 6000];
const RETRY_AFTER_CAP_MS = 60000;
const REQUEST_TIMEOUT_MS = 90000;

const MAX_FAIL_ROWS = 15;
const MAX_ANNOTATIONS = 10;
const MAX_DETAIL_CHARS = 180;

/** Maximum points each scoring dimension can contribute to the 100-point score. */
const DIMENSIONS = [
  ["reach", "Reach (robots.txt rules and edge access)", 40],
  ["read", "Read (server-rendered text and page semantics)", 25],
  ["structure", "Structure (structured data, canonical, sitemap)", 20],
  ["attribute", "Attribution (llms.txt, author, dates, licence)", 15],
];

/** Failure that carries a message written for a build log rather than a stack trace. */
class ActionError extends Error {}

/** Read a GitHub Action input, accepting both the literal and underscored env forms. */
function getInput(name, fallback = "") {
  const upper = name.toUpperCase().replace(/ /g, "_");
  const raw = process.env[`INPUT_${upper}`] ?? process.env[`INPUT_${upper.replace(/-/g, "_")}`];
  return raw === undefined ? fallback : raw.trim();
}

/** Read a boolean input, treating the usual truthy and falsy spellings as equivalent. */
function getBool(name, fallback) {
  const raw = getInput(name).toLowerCase();
  if (raw === "") return fallback;
  if (["true", "1", "yes", "y", "on"].includes(raw)) return true;
  if (["false", "0", "no", "n", "off"].includes(raw)) return false;
  throw new ActionError(`Input ${name} must be true or false, got "${raw}".`);
}

/** Escape a value for a single-line workflow command. */
function escapeCommand(value) {
  return String(value).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

/** Escape a value for one cell of a markdown table. */
function escapeCell(value) {
  return String(value).replace(/\|/g, "\\|").replace(/\s*[\r\n]+\s*/g, " ").trim();
}

/** Trim a detail string to keep the job summary compact. */
function clamp(value, max = MAX_DETAIL_CHARS) {
  const text = escapeCell(value);
  return text.length > max ? `${text.slice(0, max - 1)}\u2026` : text;
}

/** Format a number without a trailing zero decimal. */
function fmt(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "n/a";
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 10) / 10);
}

/** Emit an error annotation. */
function logError(message) {
  process.stdout.write(`::error::${escapeCommand(message)}\n`);
}

/** Emit a warning annotation. */
function logWarning(message) {
  process.stdout.write(`::warning::${escapeCommand(message)}\n`);
}

/** Emit a notice annotation. */
function logNotice(message) {
  process.stdout.write(`::notice::${escapeCommand(message)}\n`);
}

/** Append text to a file named by an environment variable, ignoring an unset variable. */
function appendToEnvFile(envName, text) {
  const path = process.env[envName];
  if (!path) return false;
  appendFileSync(path, text, "utf8");
  return true;
}

/** Write one step output, using the delimiter form for multi-line values. */
function setOutput(name, value) {
  const text = value === undefined || value === null ? "" : String(value);
  if (/[\r\n]/.test(text)) {
    const delimiter = `ghadelimiter_${randomUUID()}`;
    appendToEnvFile("GITHUB_OUTPUT", `${name}<<${delimiter}\n${text}\n${delimiter}\n`);
    return;
  }
  appendToEnvFile("GITHUB_OUTPUT", `${name}=${text}\n`);
}

/** Sleep for a number of milliseconds. */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Parse JSON, returning null instead of throwing. */
function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Pull the most useful message out of an API error envelope. */
function errorMessage(payload, text) {
  if (payload && typeof payload === "object") {
    const message = typeof payload.message === "string" ? payload.message.trim() : "";
    const code = typeof payload.error === "string" ? payload.error.trim() : "";
    if (message && code && !message.includes(code)) return `${message} (${code})`;
    if (message || code) return message || code;
  }
  const trimmed = String(text ?? "").replace(/\s+/g, " ").trim();
  return trimmed ? clamp(trimmed, 200) : "no response body";
}

/** Read retry-after as milliseconds, accepting seconds or an HTTP date. */
function retryAfterMs(response) {
  const header = response.headers.get("retry-after");
  if (!header) return null;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

/** Run a live scan, retrying twice with backoff on 429 and 5xx responses. */
async function scan(domain, apiKey) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json",
    "user-agent": USER_AGENT,
  };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const body = JSON.stringify({ domain });
  let lastFailure = "no attempt was made";

  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    let delayMs = BACKOFF_MS[attempt - 1] ?? BACKOFF_MS[BACKOFF_MS.length - 1];
    let response = null;

    try {
      response = await fetch(API_URL, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      lastFailure = `the request to ${API_URL} failed: ${err?.message ?? String(err)}`;
    }

    if (response) {
      const text = await response.text().catch(() => "");
      const payload = parseJson(text);

      if (response.ok) {
        if (!payload || typeof payload !== "object" || typeof payload.score !== "number") {
          throw new ActionError(
            `The scan API answered HTTP ${response.status} with a body this action cannot read: ${errorMessage(payload, text)}`,
          );
        }
        return {
          result: payload,
          limit: response.headers.get("ratelimit-limit"),
          remaining: response.headers.get("ratelimit-remaining"),
        };
      }

      const detail = errorMessage(payload, text);

      if (response.status === 429) {
        const wait = retryAfterMs(response);
        if (wait !== null && wait > RETRY_AFTER_CAP_MS) {
          throw new ActionError(
            `Rate limited by the Crawl Census API. It asks for ${Math.round(wait / 1000)} seconds, longer than a CI step should hold. ${detail} Set the api-key input to raise the allowance.`,
          );
        }
        if (wait !== null) delayMs = Math.max(delayMs, wait);
        lastFailure = `HTTP 429 rate limited: ${detail}`;
      } else if (response.status >= 500) {
        lastFailure = `HTTP ${response.status} from the scan API: ${detail}`;
      } else if (response.status === 401 || response.status === 403) {
        throw new ActionError(
          `The Crawl Census API rejected the credential with HTTP ${response.status}: ${detail} Check the api-key input.`,
        );
      } else {
        throw new ActionError(
          `The Crawl Census API rejected the request with HTTP ${response.status}: ${detail} Check that the domain input is a bare hostname such as example.com.`,
        );
      }
    }

    if (attempt < ATTEMPTS) await sleep(delayMs);
  }

  throw new ActionError(
    `No result after ${ATTEMPTS} attempts against the Crawl Census scan API. Last failure: ${lastFailure}`,
  );
}

/** Normalise ua_blocked, which is a boolean in the current API and an array in older payloads. */
function readUaBlocked(result) {
  const raw = result.ua_blocked;
  const probed = Array.isArray(result.bots)
    ? result.bots.filter((bot) => bot && bot.probe_blocked === true).map((bot) => String(bot.label ?? bot.id))
    : [];
  if (Array.isArray(raw)) {
    const agents = raw.map((entry) => String(entry)).filter(Boolean);
    return { blocked: agents.length > 0, agents: agents.length ? agents : probed };
  }
  if (typeof raw === "number") return { blocked: raw > 0, agents: probed };
  return { blocked: raw === true, agents: raw === true ? probed : [] };
}

/** Count registry entries with any of the given purposes, so a block count keeps its denominator. */
function botsWithPurpose(result, purposes) {
  if (!Array.isArray(result.bots)) return null;
  const matching = result.bots.filter((bot) => bot && purposes.includes(bot.purpose));
  return matching.length || null;
}

/** Non-passing checks, worst point loss first. */
function failingChecks(result) {
  const checks = Array.isArray(result.checks) ? result.checks : [];
  return checks
    .filter((check) => check && check.state && check.state !== "pass")
    .map((check) => ({
      id: String(check.id ?? "unknown"),
      state: String(check.state),
      lost: Math.max(0, Number(check.weight ?? 0) - Number(check.earned ?? 0)),
      weight: Number(check.weight ?? 0),
      detail: String(check.detail ?? ""),
    }))
    .sort((a, b) => b.lost - a.lost || a.id.localeCompare(b.id));
}

/** Build the markdown job summary, capped so a badly failing site stays readable. */
function buildSummary(context) {
  const { domain, result, minScore, failures, uaBlocked, checks, reportUrl, limit, remaining } = context;
  const score = Number(result.score);
  const checksTotal = Array.isArray(result.checks) ? result.checks.length : 0;
  const answerTotal = botsWithPurpose(result, ["search", "assist"]);
  const trainTotal = botsWithPurpose(result, ["train"]);
  const lines = [];

  lines.push(`## AI Access Check: ${escapeCell(domain)}`, "");
  lines.push(
    `Score **${fmt(score)}** of 100, grade **${escapeCell(result.grade ?? "n/a")}**, threshold ${fmt(minScore)}. ` +
      (failures.length
        ? `**Failed ${failures.length} gate${failures.length === 1 ? "" : "s"}.**`
        : "**Passed every gate.**"),
    "",
  );

  const scanned = result.scanned_at ? `Scanned ${escapeCell(result.scanned_at)}. ` : "";
  const fetched =
    result.fetch_ok === false
      ? `The origin could not be fetched${result.note ? `: ${clamp(result.note)}` : "."} Scores below depend on a fetched page, so treat them as a floor.`
      : `Fetched ${escapeCell(result.final_url ?? domain)} with HTTP ${escapeCell(result.http_status ?? "n/a")}${result.edge ? `, ${escapeCell(result.edge)} at the edge` : ""}.`;
  lines.push(`${scanned}${fetched}`, "");

  lines.push("| Dimension | Points | Of |", "| --- | --- | --- |");
  const dims = result.dimensions && typeof result.dimensions === "object" ? result.dimensions : {};
  for (const [key, label, max] of DIMENSIONS) {
    const value = Number(dims[key]);
    if (!Number.isFinite(value)) continue;
    lines.push(`| ${label} | ${fmt(value)} | ${value > max ? "n/a" : max} |`);
  }
  lines.push("");

  const answerBlocked = Number(result.blocks_answer ?? 0);
  const trainBlocked = Number(result.blocks_training ?? 0);
  lines.push(
    `- Answer-engine fetchers disallowed at the root: **${answerBlocked}**${answerTotal ? ` of ${answerTotal} tracked` : ""}.`,
  );
  lines.push(
    `- Training crawlers disallowed at the root: **${trainBlocked}**${trainTotal ? ` of ${trainTotal} tracked` : ""}.`,
  );
  lines.push(
    uaBlocked.blocked
      ? `- AI user agents refused at the edge: **yes**${uaBlocked.agents.length ? ` (${escapeCell(uaBlocked.agents.slice(0, 6).join(", "))}${uaBlocked.agents.length > 6 ? ", and more" : ""})` : ""}.`
      : "- AI user agents refused at the edge: **no**.",
  );
  lines.push(`- llms.txt: **${result.has_llms_txt ? "present" : "absent"}**.`);
  if (limit && remaining) lines.push(`- API allowance: ${escapeCell(remaining)} of ${escapeCell(limit)} remaining.`);
  lines.push("");

  if (failures.length) {
    lines.push("### Why this job failed", "");
    for (const failure of failures) lines.push(`- ${escapeCell(failure)}`);
    lines.push("");
  }

  if (checks.length) {
    lines.push(`### Checks not passing: ${checks.length} of ${checksTotal} scored`, "");
    lines.push("| Check | State | Points lost | Detail |", "| --- | --- | --- | --- |");
    for (const check of checks.slice(0, MAX_FAIL_ROWS)) {
      lines.push(
        `| \`${escapeCell(check.id)}\` | ${check.state} | ${fmt(check.lost)} of ${fmt(check.weight)} | ${clamp(check.detail)} |`,
      );
    }
    if (checks.length > MAX_FAIL_ROWS) {
      lines.push("");
      lines.push(
        `${checks.length - MAX_FAIL_ROWS} further check${checks.length - MAX_FAIL_ROWS === 1 ? "" : "s"} not shown. The full list is in the report.`,
      );
    }
    lines.push("");
  } else {
    lines.push("Every scored check passed.", "");
  }

  lines.push(`Full report: ${reportUrl}`);
  lines.push(`Scoring method: ${METHODOLOGY_URL}`);
  lines.push("", "Source: Crawl Census (crawlcensus.com)");
  return `${lines.join("\n")}\n`;
}

/** Post or update the single pull request comment carrying this result. */
async function commentOnPullRequest(summary) {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
  const eventName = process.env.GITHUB_EVENT_NAME || "";
  if (!eventName.startsWith("pull_request")) return;
  if (!token) {
    logNotice(
      "comment-on-pr is enabled but no GITHUB_TOKEN is present in the step environment, so the result was written to the job summary only.",
    );
    return;
  }

  const repository = process.env.GITHUB_REPOSITORY || "";
  const eventPath = process.env.GITHUB_EVENT_PATH || "";
  if (!repository || !eventPath) return;

  const event = parseJson(readFileSync(eventPath, "utf8"));
  const number = event?.pull_request?.number ?? event?.number;
  if (!number) return;

  const api = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/, "");
  const headers = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "user-agent": USER_AGENT,
    "x-github-api-version": "2022-11-28",
  };
  const body = JSON.stringify({ body: `${COMMENT_MARKER}\n${summary}` });
  const listUrl = `${api}/repos/${repository}/issues/${number}/comments?per_page=100`;

  const existing = await fetch(listUrl, { headers, signal: AbortSignal.timeout(30000) });
  let target = null;
  if (existing.ok) {
    const comments = parseJson(await existing.text());
    if (Array.isArray(comments)) {
      target = comments.find((comment) => typeof comment?.body === "string" && comment.body.includes(COMMENT_MARKER));
    }
  }

  const response = target
    ? await fetch(`${api}/repos/${repository}/issues/comments/${target.id}`, {
        method: "PATCH",
        headers,
        body,
        signal: AbortSignal.timeout(30000),
      })
    : await fetch(`${api}/repos/${repository}/issues/${number}/comments`, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(30000),
      });

  if (!response.ok) {
    logWarning(
      `The pull request comment could not be written: HTTP ${response.status}. The job summary still carries the result. Grant permissions: pull-requests: write.`,
    );
  }
}

/** Audit the domain, publish outputs and annotations, and decide the exit code. */
async function main() {
  const domainInput = getInput("domain");
  if (!domainInput) throw new ActionError("Input domain is required, for example example.com.");
  const domain = domainInput
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
    .replace(/\/.*$/, "")
    .replace(/\.$/, "")
    .toLowerCase();
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(domain)) {
    throw new ActionError(`Input domain "${domainInput}" is not a bare hostname such as example.com.`);
  }

  const minScoreRaw = getInput("min-score", "70") || "70";
  const minScore = Number(minScoreRaw);
  if (!Number.isFinite(minScore) || minScore < 0 || minScore > 100) {
    throw new ActionError(`Input min-score must be a number from 0 to 100, got "${minScoreRaw}".`);
  }
  const failOnAnswerBlock = getBool("fail-on-answer-engine-block", true);
  const failOnEdgeBlock = getBool("fail-on-edge-block", true);
  const wantComment = getBool("comment-on-pr", true);
  const apiKey = getInput("api-key");

  const { result, limit, remaining } = await scan(domain, apiKey);

  const score = Number(result.score);
  const grade = String(result.grade ?? "");
  const answerBlocked = Number(result.blocks_answer ?? 0);
  const trainBlocked = Number(result.blocks_training ?? 0);
  const uaBlocked = readUaBlocked(result);
  const reportUrl = typeof result.report_url === "string" && result.report_url
    ? result.report_url
    : `${REPORT_BASE}${encodeURIComponent(domain)}`;
  const answerTotal = botsWithPurpose(result, ["search", "assist"]);
  const trainTotal = botsWithPurpose(result, ["train"]);

  setOutput("score", fmt(score));
  setOutput("grade", grade);
  setOutput("blocks-answer", String(answerBlocked));
  setOutput("blocks-training", String(trainBlocked));
  setOutput("ua-blocked", String(uaBlocked.blocked));
  setOutput("report-url", reportUrl);

  const failures = [];
  if (score < minScore) {
    failures.push(
      `AI access score for ${domain} is ${fmt(score)} of 100, below the required ${fmt(minScore)}, short by ${fmt(minScore - score)} points.`,
    );
  }
  if (failOnAnswerBlock && answerBlocked > 0) {
    failures.push(
      `robots.txt on ${domain} disallows ${answerBlocked}${answerTotal ? ` of ${answerTotal} tracked` : ""} answer-engine fetchers at the site root, so those engines cannot cite the site.`,
    );
  }
  if (failOnEdgeBlock && uaBlocked.blocked) {
    failures.push(
      `${domain} refuses requests identifying as AI user agents at the edge${uaBlocked.agents.length ? ` (${uaBlocked.agents.slice(0, 6).join(", ")})` : ""} while serving a browser user agent, so robots.txt is not the effective policy.`,
    );
  }

  const checks = failingChecks(result);
  for (const failure of failures) logError(failure);

  let annotations = failures.length;
  if (!failOnAnswerBlock && answerBlocked > 0) {
    logWarning(
      `robots.txt on ${domain} disallows ${answerBlocked}${answerTotal ? ` of ${answerTotal} tracked` : ""} answer-engine fetchers; fail-on-answer-engine-block is off, so this did not fail the job.`,
    );
    annotations++;
  }
  if (!failOnEdgeBlock && uaBlocked.blocked) {
    logWarning(
      `${domain} refuses AI user agents at the edge; fail-on-edge-block is off, so this did not fail the job.`,
    );
    annotations++;
  }
  if (trainBlocked > 0) {
    logWarning(
      `robots.txt on ${domain} disallows ${trainBlocked}${trainTotal ? ` of ${trainTotal} tracked` : ""} training crawlers at the site root.`,
    );
    annotations++;
  }
  for (const check of checks) {
    if (annotations >= MAX_ANNOTATIONS) break;
    if (check.lost <= 0) continue;
    logWarning(`${check.id}: ${fmt(check.lost)} of ${fmt(check.weight)} points lost. ${check.detail}`);
    annotations++;
  }

  const summary = buildSummary({
    domain,
    result,
    minScore,
    failures,
    uaBlocked,
    checks,
    reportUrl,
    limit,
    remaining,
  });
  if (!appendToEnvFile("GITHUB_STEP_SUMMARY", summary)) process.stdout.write(`${summary}\n`);

  if (wantComment) {
    try {
      await commentOnPullRequest(summary);
    } catch (err) {
      logWarning(`The pull request comment could not be written: ${err?.message ?? String(err)}`);
    }
  }

  process.stdout.write(
    `${domain}: score ${fmt(score)} of 100, grade ${grade || "n/a"}, threshold ${fmt(minScore)}, ` +
      `${answerBlocked} answer-engine fetchers blocked, ${trainBlocked} training crawlers blocked, ` +
      `edge block ${uaBlocked.blocked ? "yes" : "no"}. ${reportUrl}\n`,
  );

  return failures.length ? 1 : 0;
}

process.on("unhandledRejection", (reason) => {
  logError(`AI Access Check stopped on an unhandled rejection: ${reason?.message ?? String(reason)}`);
  process.exit(1);
});

try {
  process.exitCode = await main();
} catch (err) {
  logError(
    err instanceof ActionError
      ? `AI Access Check: ${err.message}`
      : `AI Access Check stopped: ${err?.message ?? String(err)}`,
  );
  process.exitCode = 1;
}
