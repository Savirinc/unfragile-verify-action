// Reading what `verify` prints. The pass or fail decision rests on its exit code alone (0, 1, 2). The verdict word is
// printed as text on stderr, so it is read with one strict pattern for the table and the unverified count; when it does
// not match, the target counts as "could not check", never as passed.

const WORDS = { TRUSTED: "trusted", CAUTION: "caution", UNVERIFIED: "unverified", FLAGGED: "flagged" };
const LINE = /^\s+(TRUSTED|CAUTION|UNVERIFIED|FLAGGED)\s+(\S+)\s*$/;
const DETAIL = /^\s*(safety|flags|rep|audit|signed by|⚠)/;

/** A printable one-line version of text that did not come from us: ASCII only, no line breaks, shortened. */
export const safe = (s, n = 200) => String(s ?? "").replace(/[^\x20-\x7E]/g, "?").slice(0, n);

export function parseVerdict(stderr, target) {
  const lines = String(stderr ?? "").split(/\r?\n/);
  const hits = lines.map((l, i) => ({ m: LINE.exec(l), i })).filter((x) => x.m && x.m[2] === target);
  if (hits.length !== 1) return null;
  const next = lines[hits[0].i + 1]?.trim();
  return {
    verdict: WORDS[hits[0].m[1]],
    reason: next && !LINE.test(next) && !DETAIL.test(next) ? safe(next) : null,
    signed: lines.some((l) => /signed by .* \(Ed25519\)/.test(l)),
  };
}
