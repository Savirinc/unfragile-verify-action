// The check itself. Runs `verify` once for each target, with the package at an exact version, and fails the step when a
// target is flagged, when a check could not run, or when there was nothing to check. A check that could not run is never
// a pass. Nothing here builds a shell string: the command and its arguments go in as a list.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { parseTargetsInput, readConfig } from "./targets.mjs";
import { parseVerdict, safe } from "./verdict.mjs";

export const DEFAULT_CONFIGS = [".mcp.json", ".vscode/mcp.json", ".cursor/mcp.json", "gemini-extension.json"];
const VERSION = /^\d+\.\d+\.\d+$/;
const MAX_CONFIG_BYTES = 1_048_576;

// The check gets the environment it needs to run npm and reach the network, not every variable the job holds. npm's own
// settings (npm_config_*) are left out on purpose: they decide where the package comes from.
const KEEP = /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|TEMP|TMP|LANG|LC_[A-Z]+|CI|RUNNER_[A-Z_]+|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR|(HTTPS?|NO|ALL)_PROXY|(https?|no|all)_proxy|XDG_[A-Z_]+)$/;
export const checkEnv = (env, apiKey) => ({ ...Object.fromEntries(Object.entries(env).filter(([k]) => KEEP.test(k))), ...(apiKey ? { UNFRAGILE_API_KEY: apiKey } : {}) });
export const REGISTRY = "--registry=https://registry.npmjs.org/";
export const SCOPED_REGISTRY = "--@unfragile:registry=https://registry.npmjs.org/";   // a scoped setting in any npmrc outranks a plain --registry

/** The real command: npx, the package at an exact version, `verify` and the target as separate arguments. It runs in a
 *  fresh empty folder and names the public npm registry itself, so nothing in the repository under test (an .npmrc, a
 *  node_modules/.bin, a package.json) or on the runner (the user's and global npmrc files) can change which package runs: the thing being judged cannot replace the judge. */
export function realExec(version, apiKey, spawn = spawnSync, env = process.env) {
  return (target) => {
    const cwd = mkdtempSync(join(tmpdir(), "unfragile-verify-"));
    try {
      // no npmrc anywhere decides the run: the user and global settings files are empty files in the temporary folder
      const user = join(cwd, "user.npmrc"), glob = join(cwd, "global.npmrc");
      writeFileSync(user, ""); writeFileSync(glob, "");
      const r = spawn("npx", ["--yes", REGISTRY, SCOPED_REGISTRY, `--userconfig=${user}`, `--globalconfig=${glob}`, "-p", `@unfragile/mcp-server@${version}`, "unfragile", "verify", target], {
        shell: false, encoding: "utf8", timeout: 90_000, cwd, env: checkEnv(env, apiKey),
      });
      return { status: r.status, stderr: r.stderr ?? "", error: r.error?.code ?? null };
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  };
}

const firstLine = (t) => safe(String(t ?? "").split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "", 120);

// npx exits 1 too when it cannot fetch the package or the registry is down, so an exit 1 is "flagged" only when the reply
// holds exactly one FLAGGED line for this very target. Any other exit 1 is a check that did not run. Exit 0 needs a
// readable verdict word that is not FLAGGED (a FLAGGED word with exit 0 contradicts itself). The run fails either way.
function checkOne(target, from, exec) {
  let r;
  try { r = exec(target); } catch (e) { return { target, from, state: "could-not-check", reason: `could not start the check (${safe(e?.message, 80)})` }; }
  const v = parseVerdict(r.stderr, target);
  if (r.status === 1) {
    if (v && v.verdict === "flagged") return { target, from, state: "flagged", reason: null };
    return { target, from, state: "could-not-check", reason: `the check did not run: ${firstLine(r.stderr) || "no reply"}` };
  }
  if (r.status === 0) {
    if (!v) return { target, from, state: "could-not-check", reason: "the reply could not be read" };
    if (v.verdict === "flagged") return { target, from, state: "could-not-check", reason: "the reply contradicts its exit code" };
    return { target, from, state: v.verdict, reason: null };
  }
  if (r.error) return { target, from, state: "could-not-check", reason: `could not start npx (${safe(r.error, 30)})` };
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

// Text that came from a repository is shown inside a code span, so a link, an image or markup in a server name stays text.
export const mdCode = (s, n = 200) => { const t = safe(s, n).replace(/[`|]/g, "'"); return t ? `\`${t}\`` : ""; };
export function summaryTable(o) {
  const rows = o.results.map((r) => `| ${mdCode(r.target)} | ${r.state} | ${mdCode(r.reason ?? "")} |`);
  const un = o.unchecked.map((u) => `| ${mdCode(u.from)} | not checked | ${mdCode(u.why)} |`);
  return ["| Target | Result | Note |", "| --- | --- | --- |", ...rows, ...un].join("\n");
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
    if (statSync(real).size > MAX_CONFIG_BYTES) { errs.push({ file: f, why: "larger than 1 MB, not read" }); continue; }
    out.push({ file: f, text: readFileSync(real, "utf8") });
  }
  return { files: out, errs };
}

export function main(env = process.env, exec, platform = process.platform) {
  if (platform === "win32") { annotate("error", "could not check: this Action runs on Linux and macOS runners only"); return 1; }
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
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `### Unfragile Verify\n\n${summaryTable(o)}\n\n${o.failed ? "Failed: " + o.failures.map((f) => mdCode(f, 300)).join(" ") : "Passed."}\n`);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `verdicts=${JSON.stringify(o.results.map((r) => ({ target: r.target, verdict: r.state })))}\nflagged=${o.flagged}\nunverified=${o.unverified}\nunchecked=${o.unchecked.length}\ncould_not_check=${o.couldNotCheck}\n`);
  return o.failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main());
