// Functions with no storage and no network: hashes, paths, changes, merges and Git objects. The tests run these directly.

export type Files = Record<string, string>; // path -> SHA-256 of the text
export interface Change { path: string; old?: string | null; new: string | null }

export class Refused extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const encoder = new TextEncoder();
const hex = (buffer: ArrayBuffer) => Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
export const sha256 = async (text: string) => hex(await crypto.subtle.digest("SHA-256", encoder.encode(text)));

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: unknown): value is string => typeof value === "string" && UUID_RE.test(value);

export const isPath = (path: unknown): path is string =>
  typeof path === "string" && path.length <= 200 && /^[\w.-]+(\/[\w.-]+)*$/.test(path) && !path.split("/").some((part) => part === "." || part === ".." || part === ".git" || part === "__proto__");

// The app owns this folder and can change it while it runs. Everything else only changes with a deploy.
export const APP = "app/";
export const inApp = (path: string) => path.startsWith(APP);

export function readChanges(value: unknown): Change[] {
  if (!Array.isArray(value) || !value.length || value.length > 100) throw new Refused(400, "`changes` is a list of 1 to 100 changes");
  return value.map((change) => {
    const { path, old = null, new: text } = (change ?? {}) as Record<string, unknown>;
    if (!isPath(path)) throw new Refused(400, "Each change needs a `path` such as app/index.js");
    if (!(old === null || typeof old === "string") || !(text === null || typeof text === "string")) throw new Refused(400, `${path}: \`old\` and \`new\` are text, and \`new\` can be null`);
    return { path, old: old as string | null, new: text as string | null };
  });
}

// `texts` has the text of each file that is changed. The result has the new text, or null where a file goes.
export function applyChanges(changes: Change[], texts: Map<string, string>): Map<string, string | null> {
  const after = new Map<string, string | null>(texts);
  const touched = new Set<string>();
  for (const { path, old, new: text } of changes) {
    touched.add(path);
    if (text === null) {
      if (after.get(path) == null) throw new Refused(409, `${path} doesn't exist`);
      after.set(path, null);
    } else if (old == null) after.set(path, text);
    else {
      const parts = old ? (after.get(path) ?? "").split(old) : [];
      if (parts.length !== 2) throw new Refused(409, `${path}: \`old\` is in the file ${Math.max(0, parts.length - 1)} times, and has to be there once`);
      after.set(path, parts.join(text));
    }
  }
  return new Map([...after].filter(([path]) => touched.has(path)));
}

interface Edit { from: number; to: number; lines: string[] }

// The edits that turn lines `a` into lines `b`.
export function edits(a: string[], b: string[]): Edit[] {
  let start = 0, end = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  while (end < Math.min(a.length, b.length) - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const x = a.slice(start, a.length - end), y = b.slice(start, b.length - end);
  if (!x.length && !y.length) return [];
  if (x.length * y.length > 2e6) return [{ from: start, to: a.length - end, lines: y }]; // Too big to compare line by line.
  const width = y.length + 1, common = new Uint32Array((x.length + 1) * width);
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--)
    common[i * width + j] = x[i] === y[j] ? common[(i + 1) * width + j + 1] + 1 : Math.max(common[(i + 1) * width + j], common[i * width + j + 1]);
  const found: Edit[] = [];
  let current: Edit | null = null;
  for (let i = 0, j = 0; i < x.length || j < y.length;) {
    if (i < x.length && j < y.length && x[i] === y[j]) { i++; j++; current = null; continue; }
    if (!current) found.push(current = { from: start + i, to: start + i, lines: [] });
    if (i < x.length && (j === y.length || common[(i + 1) * width + j] >= common[i * width + j + 1])) { i++; current.to++; } else current.lines.push(y[j++]);
  }
  return found;
}

// Both sides started from `base`. Null means that they changed the same place in different ways.
export function mergeText(base: string, ours: string, theirs: string): string | null {
  if (ours === theirs || theirs === base) return ours;
  if (ours === base) return theirs;
  const lines = base.split("\n"), mine = edits(lines, ours.split("\n")), all = [...mine];
  for (const edit of edits(lines, theirs.split("\n"))) {
    const near = mine.filter((other) => other.from <= edit.to && edit.from <= other.to);
    if (near.some((other) => JSON.stringify(other) !== JSON.stringify(edit))) return null;
    if (!near.length) all.push(edit);
  }
  for (const { from, to, lines: added } of all.sort((a, b) => b.from - a.from)) lines.splice(from, to - from, ...added);
  return lines.join("\n");
}

// Characters that hide, or turn the text around them, spelled out so that a reviewer sees them.
export const visible = (text: string) => text.replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\u{e0000}-\u{e007f}]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);

export function diffText(before: string | null, after: string | null): string {
  const a = before === null ? [] : before.split("\n"), b = after === null ? [] : after.split("\n");
  return edits(a, b).flatMap(({ from, to, lines }) => [
    `@@ line ${from + 1} @@`,
    ...a.slice(Math.max(0, from - 2), from).map((line) => `  ${visible(line)}`),
    ...a.slice(from, to).map((line) => `- ${visible(line)}`),
    ...lines.map((line) => `+ ${visible(line)}`),
    ...a.slice(to, to + 2).map((line) => `  ${visible(line)}`),
  ]).join("\n");
}

// Git objects, so that a version is also a commit and `git clone` works. Git names an object by the SHA-1 of its header and body,
// and reads it compressed with zlib, which CompressionStream calls "deflate".
export interface GitObject { id: string; bytes: Uint8Array }

export async function gitObject(type: "blob" | "tree" | "commit", body: Uint8Array): Promise<GitObject> {
  const header = encoder.encode(`${type} ${body.length}\0`), raw = new Uint8Array(header.length + body.length);
  raw.set(header);
  raw.set(body, header.length);
  const id = hex(await crypto.subtle.digest("SHA-1", raw));
  const packed = new Response(raw).body!.pipeThrough(new CompressionStream("deflate"));
  return { id, bytes: new Uint8Array(await new Response(packed).arrayBuffer()) };
}

// `blobs` is path -> Git's name for that file. Gives every folder as a tree, the root last.
export async function gitTrees(blobs: Record<string, string>): Promise<GitObject[]> {
  const made: GitObject[] = [];
  const folder = async (prefix: string): Promise<string> => {
    const entries = new Map<string, { mode: string; id: string }>();
    for (const path of Object.keys(blobs)) {
      if (!path.startsWith(prefix)) continue;
      const [name, ...rest] = path.slice(prefix.length).split("/");
      if (!rest.length) entries.set(name, { mode: "100644", id: blobs[path] });
      else if (!entries.has(name)) entries.set(name, { mode: "40000", id: await folder(`${prefix}${name}/`) });
    }
    // Git sorts a folder as if its name ended in a slash.
    const key = ([name, { mode }]: [string, { mode: string }]) => (mode === "40000" ? `${name}/` : name);
    const sorted = [...entries].sort((a, b) => (key(a) < key(b) ? -1 : 1));
    const parts = sorted.flatMap(([name, { mode, id }]) => [encoder.encode(`${mode} ${name}\0`), Uint8Array.from(id.match(/../g)!, (byte) => parseInt(byte, 16))]);
    const body = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
    let at = 0;
    for (const part of parts) { body.set(part, at); at += part.length; }
    const tree = await gitObject("tree", body);
    made.push(tree);
    return tree.id;
  };
  await folder("");
  return made;
}

export function gitCommit(about: { tree: string; parent: string | null; by: string; note: string; at: number }): Promise<GitObject> {
  const by = about.by.replace(/[<>\n\0]/g, "").trim() || "someone", who = `${by} <fabric@localhost> ${Math.floor(about.at / 1000)} +0000`;
  return gitObject("commit", encoder.encode(`tree ${about.tree}\n${about.parent ? `parent ${about.parent}\n` : ""}author ${who}\ncommitter ${who}\n\n${about.note}\n`));
}

// An address counts as one sender. For IPv6 that is the network, since one person has all of it.
export const senderOf = (ip: string | null) => (ip ?? "local").split(":").slice(0, 4).join(":");

export async function readBody(request: Request, most: number): Promise<string> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of (request.body ?? []) as AsyncIterable<Uint8Array>) {
    if ((size += part.length) > most) throw new Refused(413, `That's more than ${Math.floor(most / 1024)} KB`);
    parts.push(part);
  }
  return new Blob(parts).text();
}
