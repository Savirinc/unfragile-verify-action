// The check itself. Runs `verify` once for each target, with the package at an exact version, and fails the step when a
// target is flagged, when a check could not run, or when there was nothing to check. A check that could not run is never
// a pass. Nothing here builds a shell string: the command and its arguments go in as a list.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve, sep, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { parseTargetsInput, readConfig } from "./targets.mjs";
import { parseVerdict, safe } from "./verdict.mjs";

export const DEFAULT_CONFIGS = [".mcp.json", ".vscode/mcp.json", ".cursor/mcp.json", "gemini-extension.json"];
const VERSION = /^\d+\.\d+\.\d+$/;

/** The real command: npx, the package at an exact version, `verify` and the target as separate arguments. */
export function realExec(version, apiKey) {
  return (target) => {
    const r = spawnSync("npx", ["--yes", "-p", `@unfragile/mcp-server@${version}`, "unfragile", "verify", target], {
      shell: false, encoding: "utf8", timeout: 90_000, env: { ...process.env, ...(apiKey ? { UNFRAGILE_API_KEY: apiKey } : {}) },
    });
    return { status: r.status, stderr: r.stderr ?? "" };
  };
}

function checkOne(target, from, exec) {
  let r;
  try { r = exec(target); } catch (e) { return { target, from, state: "could-not-check", reason: `could not start the check (${safe(e?.message, 80)})` }; }
  if (r.status === 1) return { target, from, state: "flagged", reason: parseVerdict(r.stderr, target)?.reason ?? null, signed: false };
  if (r.status === 0) {
    const v = parseVerdict(r.stderr, target);
    if (!v) return { target, from, state: "could-not-check", reason: "the reply could not be read" };
    return { target, from, state: v.verdict, reason: v.reason, signed: v.signed };
  }
  return { target, from, state: "could-not-check", reason: r.status === null ? "the check timed out or did not start" : `verification unavailable (exit ${r.status})` };
}

/** Everything the step decides, with the pieces passed in so a test can hand in a stand-in for the command. */
export function runAll({ targetsInput, configs, failOn = "flagged", allowUnverified = false, exec }) {
  const refused = [], unchecked = [], wanted = [];
  const t = parseTargetsInput(targetsInput);
  wanted.push(...t.targets); unchecked.push(...t.refused);
  for (const c of configs) { const r = readConfig(c.file, c.text); wanted.push(...r.targets); unchecked.push(...r.unchecked); }
  const seen = new Set(), results = [];
  for (const w of wanted) { if (seen.has(w.target)) continue; seen.add(w.target); results.push(checkOne(w.target, w.from, exec)); }

  const failures = [], warnings = [];
  for (const r of results) {
    if (r.state === "flagged") failures.push(`${r.target} is flagged`);
    else if (r.state === "could-not-check") (allowUnverified ? warnings : failures).push(`could not check ${r.target}: ${r.reason}`);
    else if (r.state === "unverified" && failOn === "unverified") failures.push(`${r.target} is unverified`);
  }
  for (const u of unchecked) {
    const msg = `${safe(u.from, 120)} not checked: ${safe(u.why, 120)}`;
    if (u.kind === "unreadable") (allowUnverified ? warnings : failures).push(msg);
    else if (failOn === "unverified") failures.push(msg); else warnings.push(msg);
  }
  if (results.length === 0) failures.push("nothing to check: no target was named and no config file named a package this reads");
  const count = (s) => results.filter((r) => r.state === s).length;
  return { results, unchecked, failures, warnings, flagged: count("flagged"), unverified: count("unverified"), couldNotCheck: count("could-not-check"), failed: failures.length > 0 };
}

const cell = (s) => safe(s).replace(/\|/g, "/");
export function summaryTable(o) {
  const rows = o.results.map((r) => `| ${cell(r.target)} | ${r.state} | ${cell(r.reason ?? "")} | ${r.signed ? "yes" : "no"} |`);
  const un = o.unchecked.map((u) => `| ${cell(u.from)} | not checked | ${cell(u.why)} | no |`);
  return ["| Target | Verdict | Reason | Signed |", "| --- | --- | --- | --- |", ...rows, ...un].join("\n");
}

const enc = (s) => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const annotate = (level, msg) => console.log(`::${level}::${enc(safe(msg, 300))}`);

function readConfigFiles(list, explicit, workspace) {
  const root = realpathSync(workspace), out = [], errs = [];
  for (const f of list) {
    if (isAbsolute(f) || f.split(/[\\/]/).includes("..")) { errs.push({ file: f, why: "must be a path inside the repository" }); continue; }
    const p = resolve(root, f);
    if (!existsSync(p)) { if (explicit) errs.push({ file: f, why: "file not found" }); continue; }
    const real = realpathSync(p);
    if (real !== root && !real.startsWith(root + sep)) { errs.push({ file: f, why: "resolves outside the repository" }); continue; }
    out.push({ file: f, text: readFileSync(real, "utf8") });
  }
  return { files: out, errs };
}

export function main(env = process.env, exec) {
  const failOn = (env.INPUT_FAIL_ON || "flagged").trim(), version = (env.INPUT_VERSION || "").trim();
  if (!["flagged", "unverified"].includes(failOn)) { annotate("error", `fail-on must be flagged or unverified, not ${safe(failOn, 30)}`); return 1; }
  if (!VERSION.test(version)) { annotate("error", `version must be an exact version such as 0.13.3, not ${safe(version, 30)}`); return 1; }
  const list = (env.INPUT_CONFIG_FILES || "").split("\n").map((x) => x.trim()).filter(Boolean);
  const { files, errs } = readConfigFiles(list.length ? list : DEFAULT_CONFIGS, list.length > 0, env.GITHUB_WORKSPACE || process.cwd());
  const o = runAll({ targetsInput: env.INPUT_TARGETS, configs: files, failOn, allowUnverified: (env.INPUT_ALLOW_UNVERIFIED || "").trim() === "true", exec: exec ?? realExec(version, env.INPUT_API_KEY || "") });
  for (const e of errs) o.failures.push(`${safe(e.file, 120)}: ${e.why}`);
  o.failed = o.failures.length > 0;

  console.log(summaryTable(o));
  for (const m of o.failures) annotate("error", m);
  for (const m of o.warnings) annotate("warning", m);
  console.log(`\n${o.results.length} checked, ${o.flagged} flagged, ${o.unverified} unverified, ${o.couldNotCheck} could not be checked, ${o.unchecked.length} not checked.`);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `### Unfragile Verify\n\n${summaryTable(o)}\n\n${o.failed ? "Failed: " + o.failures.map((f) => safe(f)).join("; ") : "Passed."}\n`);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `verdicts=${JSON.stringify(o.results.map((r) => ({ target: r.target, verdict: r.state, reason: r.reason })))}\nflagged=${o.flagged}\nunverified=${o.unverified}\nunchecked=${o.unchecked.length}\ncould_not_check=${o.couldNotCheck}\n`);
  return o.failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main());
