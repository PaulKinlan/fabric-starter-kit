// What the owner hears without opening their page: that there are new messages, pull requests or problems, by webhook or in a feed.
// It says how many and where, and never what a stranger wrote. The channel it lands in may be read by many, or by an agent that would
// take a stranger's words for the owner's. kernel/store.ts keeps the notices and sends them.
import { Refused } from "./core.ts";

export type Kind = "message" | "pull" | "problem";
export interface Notice {
  id: number;
  kind: Kind;
  path: string;
  at: number;
}
export interface HookInfo {
  id: string;
  host: string;
  end: string;
  kinds: Kind[];
  sent: number | null;
  wrong: string | null;
  paused: boolean;
}
export const KINDS: Record<Kind, [one: string, many: string]> = {
  message: ["message", "messages"],
  pull: ["pull request", "pull requests"],
  problem: ["problem", "problems"],
};

// Things that come together go together, and then it is quiet for a while, so that no stranger can make this ring all day.
export const GATHER = 5000,
  QUIET = 5 * 60_000,
  MOST_FAILURES = 10;
// A minute, two, four, up to six hours. After ten times it stops until the owner sends a test that arrives.
export const nextTry = (failures: number) => Math.min(60_000 * 2 ** (failures - 1), 6 * 3_600_000);

export function readHook(address: string, kinds: string[], site: URL): { address: string; kinds: Kind[] } {
  let to: URL;
  try {
    to = new URL(address.trim());
  } catch {
    throw new Refused(400, "That isn't an address");
  }
  const local = (url: URL) => /^(localhost|127\.0\.0\.1)$/.test(url.hostname);
  if (to.protocol !== "https:" && !(to.protocol === "http:" && local(to) && local(site))) throw new Refused(400, "The address has to start with https://");
  if (to.username || to.password) throw new Refused(400, "Leave the name and password out of the address");
  if (to.href.length > 1000) throw new Refused(400, "That address is too long");
  // A notice in this site's own inbox would be a new message, and so a new notice.
  if (to.host === site.host) throw new Refused(400, "That is this site. Give an address somewhere else");
  const known = (Object.keys(KINDS) as Kind[]).filter((kind) => kinds.includes(kind));
  if (!known.length) throw new Refused(400, "Choose what to hear about");
  return { address: to.href, kinds: known };
}

const listed = (words: string[]) => (words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}` : words[0]);
export function noticeText(count: Partial<Record<Kind, number>>, site: string): string {
  const words = (Object.keys(KINDS) as Kind[]).filter((kind) => count[kind]).map((kind) => `${count[kind]} new ${KINDS[kind][count[kind] === 1 ? 0 : 1]}`);
  return `${listed(words)} at ${new URL(site).host}: ${site}/_fabric/admin`;
}

// Chat services each have a form of their own, and some refuse what they don't know. Anyone else gets all of it. `id` grows with each
// notice, so whoever gets one twice can tell.
export function hookBody(address: string, text: string, more: { site: string; id: number; new: Partial<Record<Kind, number>> }): object {
  const { hostname } = new URL(address);
  if (/^(hooks\.slack\.com|chat\.googleapis\.com)$/.test(hostname)) return { text };
  if (/(^|\.)(discord|discordapp)\.com$/.test(hostname)) return { content: text, allowed_mentions: { parse: [] } };
  return { text, ...more };
}

const xml = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export function feedOf(notices: Notice[], site: string, since: number): string {
  const host = xml(new URL(site).host),
    when = (at: number) => new Date(at).toISOString();
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
<title>For the owner of ${host}</title>
<id>${xml(site)}/_fabric/admin</id>
<link href="${xml(site)}/_fabric/admin"/>
<author><name>${host}</name></author>
<updated>${when(notices[0]?.at ?? since)}</updated>
${notices.map(({ id, kind, path, at }) => `<entry><title>New ${KINDS[kind][0]}</title><id>${xml(site)}/_fabric/admin#notice-${id}</id><link href="${xml(site + path)}"/><updated>${when(at)}</updated></entry>`).join("\n")}
</feed>
`;
}
