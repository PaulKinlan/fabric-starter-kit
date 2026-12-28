// What an address may bring into the kernel's own pages. Anyone can write a link, so all of it is checked here. It has no page in it, so the
// tests run it as it is.

// Where someone goes after they signed in: a page of this site, and never another site. The browser reads the address here, so what it
// passes over, such as a tab between two slashes, can't lead anywhere else than what was checked.
export const backTo = (address, origin) => {
  try {
    const url = new URL(address, origin);
    return url.origin === origin ? url.pathname + url.search + url.hash : "/";
  } catch {
    return "/";
  }
};

// A link to a fork carries its changes, compressed, after the #. Browsers don't send that part to the server.
export const LONGEST_LINK = 2_000_000,
  MOST_UNPACKED = 5_000_000;
const joined = (parts, size) => {
  const all = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
};
// A few letters can unpack to gigabytes, so this counts while it reads.
const through = async (stream, bytes, most = Infinity) => {
  const parts = [],
    reader = new Blob([bytes]).stream().pipeThrough(stream).getReader();
  let size = 0;
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    if ((size += read.value.length) > most) {
      reader.cancel().catch(() => {});
      throw new Error("That link holds too much");
    }
    parts.push(read.value);
  }
  return joined(parts, size);
};
export const pack = async (value) =>
  btoa(
    Array.from(await through(new CompressionStream("deflate-raw"), new TextEncoder().encode(JSON.stringify(value))), (byte) => String.fromCharCode(byte)).join(
      "",
    ),
  )
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
export const unpack = async (words) => {
  if (words.length > LONGEST_LINK) throw new Error("That link holds too much");
  let bytes;
  try {
    bytes = Uint8Array.from(atob(words.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt());
  } catch {
    throw new Error("That link is broken");
  }
  const text = await through(new DecompressionStream("deflate-raw"), bytes, MOST_UNPACKED).catch((error) => {
    throw error.message === "That link holds too much" ? error : new Error("That link is broken");
  });
  try {
    return JSON.parse(new TextDecoder().decode(text));
  } catch {
    throw new Error("That link is broken");
  }
};

export const isAppPath = (path) =>
  typeof path === "string" && path.length <= 200 && /^app(\/[^/\\]+)+$/.test(path) && !path.split("/").some((part) => part.startsWith("."));
const plain = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const whole = (path, value) => {
  if (!isAppPath(path)) throw new Error(`Only files in app/ can change here, and not ${String(path).slice(0, 100)}`);
  if (value !== null && typeof value !== "string") throw new Error(`Change for ${path} needs a string or null "new" value`);
};
// The files with a bundle put over them. A bundle is { note, changes: [{ path, old, new }] }, or { "app/index.js": "all of it" }, where null deletes. What an agent
// put next to those files is left out.
export const withBundle = (files, bundle) => {
  if (!plain(bundle)) throw new Error("Expected a JSON object");
  const next = new Map(Object.entries(files)),
    given = Array.isArray(bundle.changes)
      ? bundle.changes
      : Object.entries(bundle)
          .filter(([path]) => path.startsWith("app/"))
          .map(([path, body]) => ({ path, new: body }));
  if (!given.length) throw new Error("No app/ files found in that JSON bundle");
  for (const change of given) {
    whole(change?.path, change?.new);
    const { path, old, new: body } = change,
      now = next.get(path);
    if (body === null) next.delete(path);
    else if (typeof old === "string" && now !== undefined) {
      const at = now.indexOf(old);
      if (at < 0) throw new Error(`Text to replace not found in ${path}`);
      next.set(path, now.slice(0, at) + body + now.slice(at + old.length));
    } else next.set(path, body);
  }
  return { files: Object.fromEntries(next), applied: given.length, note: typeof bundle.note === "string" ? bundle.note.slice(0, 200) : null };
};
