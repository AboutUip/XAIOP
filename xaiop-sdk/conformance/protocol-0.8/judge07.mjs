/**
 * Cursor-independent lines that protocol 0.7 always rejects.
 * Does not treat `>'item`, `>?2`, `:'item value`, or `+2:x` as 0.7 failures.
 * Product parsers have no protocol switch; this judge is not one.
 */

/** @param {string} line */
function notA07Failure(line) {
  if (line.startsWith(">'") || line.startsWith(">?")) return true;
  if (line.startsWith(":'")) return true;
  if (line.startsWith("+") && line.includes(":")) return true;
  return false;
}

/**
 * @param {string} line logical line, no trailing newline
 * @returns {boolean} true only for the cursor-independent 0.7 rejects in plan section 7
 */
export function rejectedBy07(line) {
  if (typeof line !== "string" || notA07Failure(line)) return false;
  if (/^\+\d+$/.test(line)) return true;
  if (line === "?-1") return true;
  if (/^\?\d+\.\.\d+$/.test(line)) return true;
  if (/^\?'[^\s:]+$/.test(line)) return true;
  if (line.startsWith("'") && !line.includes(":") && /^'[^\s:]+ /.test(line)) return true;
  if (countOf(line, ">>") === 1 && !line.includes(":") && (line.startsWith("~") || line.startsWith("^"))) {
    const body = line.slice(1);
    const parts = body.split(">>");
    if (parts.length === 2 && parts[0] && parts[1] && !parts[0].includes(">") && !parts[1].includes(">")) {
      return true;
    }
  }
  if (
    line.startsWith("%") &&
    !line.includes(":") &&
    countOf(line, ">") === 1
  ) {
    const body = line.slice(1);
    const gt = body.indexOf(">");
    if (gt > 0 && gt < body.length - 1 && !body.slice(0, gt).includes(">") ) return true;
  }
  return false;
}

/** @param {string} s @param {string} token */
function countOf(s, token) {
  let n = 0;
  let i = 0;
  while (i <= s.length - token.length) {
    if (s.startsWith(token, i)) {
      n++;
      i += token.length;
    } else i++;
  }
  return n;
}
