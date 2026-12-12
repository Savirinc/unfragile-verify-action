// What may be checked, and how a target is read. Config files and the `targets` input come from the repository under
// test, so in a pull request they are written by whoever opened it: every target is checked against a strict pattern
// before it is used for anything, and a line that fails is refused, never repaired.

const MAX = 214;                                   // npm's own limit on a package name
const NPM = /^(?:@[A-Za-z0-9][A-Za-z0-9._~-]*\/)?[A-Za-z0-9][A-Za-z0-9._~-]*$/;
const PYPI = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const MCP = /^(?:@?[A-Za-z0-9][A-Za-z0-9._~-]*\/)?[A-Za-z0-9][A-Za-z0-9._~-]*$/;
const RULES = { npm: NPM, pypi: PYPI, mcp: MCP };

/** One target line (npm:name, pypi:name or mcp:name) to a clean target, or the reason it was refused. */
export function validateTarget(raw) {
  if (typeof raw !== "string") return { ok: false, reason: "not text" };
  const s = raw.trim();
  const at = s.indexOf(":");
  const kind = at > 0 ? s.slice(0, at) : "";
  const name = at > 0 ? s.slice(at + 1) : "";
  if (!Object.hasOwn(RULES, kind)) return { ok: false, reason: "must start with npm:, pypi: or mcp:" };
  if (name.length === 0 || s.length > MAX + 5 || name.length > MAX) return { ok: false, reason: "name is empty or too long" };
  if (!RULES[kind].test(name)) return { ok: false, reason: `not a valid ${kind} name` };
  return { ok: true, target: `${kind}:${name}` };
}

/** The `targets` input: one per line; blank lines and lines starting with # are ignored. */
export function parseTargetsInput(text) {
  const targets = [], refused = [];
  for (const line of String(text ?? "").split("\n")) {
    const l = line.trim();
    if (!l || l.startsWith("#")) continue;
    const v = validateTarget(l);
    if (v.ok) targets.push({ target: v.target, from: "targets input" }); else refused.push({ from: "targets input", kind: "unreadable", why: v.reason, text: l });
  }
  return { targets, refused };
}

// A package spec as written in a launcher line: name, name@version, @scope/name@version. The version is dropped: the
// check is about the package, not a release of it.
const NPM_SPEC = /^(@[^/@]+\/[^/@]+|[^/@]+)(?:@[^@]+)?$/;
const PY_SPEC = /^([^=@<>!~\[\] ]+)(?:==[^=\s]+|@[A-Za-z0-9._-]+)?$/;
const YES = new Set(["-y", "--yes"]);

function fromLauncher(command, args) {
  if (typeof command !== "string") return { kind: "unreadable", why: "command is not text" };
  if (!Array.isArray(args) || args.some((a) => typeof a !== "string")) return { kind: "unreadable", why: "args are not a list of text" };
  const bin = command;
  let eco, rest;
  if (bin === "npx") { eco = "npm"; rest = args; }
  else if (bin === "uvx") { eco = "pypi"; rest = args; }
  else if (bin === "pipx" && args[0] === "run") { eco = "pypi"; rest = args.slice(1); }
  else return { kind: "local", why: `${bin.slice(0, 40)} is not a package launcher this reads` };
  let i = 0;
  if (eco === "npm") while (i < rest.length && YES.has(rest[i])) i++;
  const spec = rest[i];
  if (spec === undefined) return { kind: "unreadable", why: "no package named" };
  if (spec.startsWith("-")) return { kind: "unreadable", why: "a flag before the package that this does not read" };
  const m = (eco === "npm" ? NPM_SPEC : PY_SPEC).exec(spec);
  if (!m) return { kind: "unreadable", why: "package spec in a form this does not read" };
  const v = validateTarget(`${eco}:${m[1]}`);
  return v.ok ? { target: v.target } : { kind: "unreadable", why: v.reason };
}

/** The MCP servers one config file names. Plain launcher lines become targets; a remote URL or another program is listed
 *  as not checked; anything that looks like a launcher but cannot be read is "unreadable" and fails the run. A file can
 *  hold both `mcpServers` and `servers` (VS Code reads `servers`): both are read, so neither can hide the other. An entry
 *  that has a command is read by its command, whatever else it holds. */
export function readConfig(file, text) {
  let doc;
  try { doc = JSON.parse(text); } catch { return { targets: [], unchecked: [{ from: file, kind: "unreadable", why: "not valid JSON (comments are not read)" }] }; }
  if (!doc || typeof doc !== "object") return { targets: [], unchecked: [] };
  const targets = [], unchecked = [];
  for (const key of ["mcpServers", "servers"]) {
    const servers = doc[key];
    if (servers === undefined) continue;
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) { unchecked.push({ from: `${file}: ${key}`, kind: "unreadable", why: "the servers entry is not an object" }); continue; }
    for (const [name, e] of Object.entries(servers)) {
      const from = `${file}: ${key}.${name}`;
      if (!e || typeof e !== "object") { unchecked.push({ from, kind: "unreadable", why: "entry is not an object" }); continue; }
      if (e.command === undefined && (typeof e.url === "string" || typeof e.httpUrl === "string")) { unchecked.push({ from, kind: "remote", why: "remote server URL" }); continue; }
      const r = fromLauncher(e.command, e.args ?? []);
      if (r.target) targets.push({ target: r.target, from }); else unchecked.push({ from, kind: r.kind, why: r.why });
    }
  }
  return { targets, unchecked };
}
