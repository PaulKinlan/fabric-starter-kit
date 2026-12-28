// JSONC is JSON with comments and trailing commas, the format of wrangler.jsonc. Scripts that read the config use
// this, so that they see what wrangler sees. The stripper keeps strings whole: a "//" inside one is text, not a comment.
// @ts-check
/** @param {string} raw */
export const stripJsonc = (raw) => {
  let out = "",
    inStr = false,
    esc = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i],
      next = raw[i + 1];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < raw.length && raw[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) {
        if (raw[i] === "\n") out += "\n";
        i++;
      }
      i++;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, "$1");
};
