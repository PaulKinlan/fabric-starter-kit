// The one Durable Object. It keeps every version of the source, the pull requests, the inbox and the owner's sign-in, and it runs the
// app's code in facets: children of this object, each with a database of its own, that can reach nothing else.
import { DurableObject } from "cloudflare:workers";
import {
  applyChanges,
  buildPackfile,
  diffText,
  gitCommit,
  gitObject,
  gitTrees,
  inApp,
  inflateLooseGitObject,
  isUuid,
  APP,
  mergeText,
  parseCommitRefs,
  parseTreeRefs,
  readBytes,
  readChanges,
  Refused,
  sha256,
  type Files,
} from "./core.ts";
import { feedOf, GATHER, hookBody, MOST_FAILURES, nextTry, noticeText, QUIET, readHook, type HookInfo, type Kind, type Notice } from "./notices.ts";
import { groupOf, p75, scrub, stepOf, type Health, type Problem, type ProblemGroup, type Reports } from "./reports.ts";
import { SOURCE, SOURCE_HASH } from "./source.ts";
import { STARTER_APP_HASH } from "./starter.ts";
import type {
  AccountActivity,
  AgentKey,
  AccountPasskey,
  AccountPasskeyInfo,
  Actor,
  Env,
  ForkInboxThread,
  Message,
  Outcome,
  OwnerRecord,
  Pull,
  ResolvedVisitorAgent,
  Review,
  User,
  Version,
  VersionDetail,
  VisitorAgentClaim,
  VisitorAgentInfo,
} from "./types.ts";

type PullRow = Omit<Pull, "id" | "words" | "running" | "deployOnly" | "accountId" | "agentName" | "verified"> & {
  id: number;
  public_id: string;
  files: string | null;
  allowed: string | null;
  seeded: number;
  token: string;
  account_id: string | null;
  agent_name: string | null;
  verified: number;
  commit_id: string | null;
};

const schema = `
  CREATE TABLE IF NOT EXISTS files (hash TEXT PRIMARY KEY, body TEXT NOT NULL, git TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS objects (id TEXT PRIMARY KEY, bytes BLOB NOT NULL);
  CREATE TABLE IF NOT EXISTS versions (id INTEGER PRIMARY KEY, files TEXT NOT NULL, note TEXT NOT NULL, by TEXT NOT NULL, at INTEGER NOT NULL, commit_id TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS pulls (id INTEGER PRIMARY KEY AUTOINCREMENT, public_id TEXT, base INTEGER NOT NULL, files TEXT, revision TEXT, note TEXT NOT NULL, by TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open', answer TEXT, version INTEGER, allowed TEXT, seeded INTEGER NOT NULL DEFAULT 0, token TEXT NOT NULL UNIQUE, at INTEGER NOT NULL,
    kind TEXT NOT NULL DEFAULT 'pull', account_id TEXT, agent_name TEXT, verified INTEGER NOT NULL DEFAULT 0, commit_id TEXT);
  CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY, conversation TEXT NOT NULL, by TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL,
    account_id TEXT, agent_name TEXT, verified INTEGER NOT NULL DEFAULT 0, fork_id TEXT, is_reply INTEGER);
  CREATE INDEX IF NOT EXISTS messages_by_conversation ON messages (conversation, id);
  CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, name TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS account_passkeys (id TEXT PRIMARY KEY, account TEXT NOT NULL, public_key TEXT NOT NULL, counter INTEGER NOT NULL, label TEXT NOT NULL DEFAULT '', at INTEGER, last_used INTEGER, rp_id TEXT NOT NULL DEFAULT '');
  CREATE TABLE IF NOT EXISTS sessions (ticket TEXT PRIMARY KEY, account TEXT NOT NULL, until INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS visitor_agent_claims (id TEXT PRIMARY KEY, name TEXT NOT NULL, scopes TEXT NOT NULL, account TEXT, requested_account TEXT, code_hash TEXT, status TEXT NOT NULL DEFAULT 'pending', at INTEGER NOT NULL, until INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS visitor_agents (id TEXT PRIMARY KEY, account TEXT NOT NULL, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL, at INTEGER NOT NULL, last_used INTEGER, last_action TEXT, last_action_at INTEGER, revoked INTEGER);
  CREATE INDEX IF NOT EXISTS visitor_agents_by_account ON visitor_agents (account, revoked);
  CREATE TABLE IF NOT EXISTS tries (what TEXT NOT NULL, sender TEXT NOT NULL, at INTEGER NOT NULL);
  DROP INDEX IF EXISTS tries_by_time;
  CREATE INDEX IF NOT EXISTS tries_by_sender ON tries (what, sender);
  CREATE INDEX IF NOT EXISTS tries_by_age ON tries (at);
  CREATE TABLE IF NOT EXISTS challenges (key TEXT PRIMARY KEY, value TEXT NOT NULL, until INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS challenges_by_age ON challenges (until);
  CREATE TABLE IF NOT EXISTS problems (key TEXT PRIMARY KEY, place TEXT NOT NULL, type TEXT NOT NULL, message TEXT NOT NULL, stack TEXT NOT NULL, page TEXT NOT NULL, browser TEXT NOT NULL,
    first_version INTEGER NOT NULL, last_version INTEGER NOT NULL, count INTEGER NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS problems_by_time ON problems (place, last);
  CREATE TABLE IF NOT EXISTS notices (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, path TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS hooks (id TEXT PRIMARY KEY, address TEXT NOT NULL UNIQUE, site TEXT NOT NULL, kinds TEXT NOT NULL, seen INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0, wrong TEXT, sent INTEGER, next INTEGER);
  CREATE TABLE IF NOT EXISTS speed (place TEXT NOT NULL, version INTEGER NOT NULL, metric TEXT NOT NULL, day INTEGER NOT NULL, step INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (place, version, metric, day, step));`;

// The app runs with the same date as the kernel, which has it from wrangler.jsonc.
const COMPATIBILITY_DATE = /"compatibility_date"\s*:\s*"(\d{4}-\d{2}-\d{2})"/.exec(SOURCE["wrangler.jsonc"])![1];
// What runs around the app's code.
const START = `import { DurableObject } from "cloudflare:workers";
import app from "./index.js";
const PEOPLE = "~people/";
// What the app logs as an error or a warning goes with its next answer, in a header that the kernel takes off.
const said = [], words = (value) => value instanceof Error ? String(value) : typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
const keep = (type, values) => { try { if (said.length < 10) said.push({ type, message: values.map(words).join(" ").slice(0, 500), stack: String(values.find((value) => value instanceof Error)?.stack ?? "").slice(0, 2000) }); } catch {} };
for (const [name, type] of [["error", "server-log"], ["warn", "server-warning"]]) { const log = console[name]; console[name] = (...values) => { log.apply(console, values); keep(type, values); }; }
// What the app tells the pages that are open now. It goes the same way, once the app has answered. kernel/browser/fork.html has this too.
const teller = (told) => (topic, data = null) => {
  const text = JSON.stringify(data);
  if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(topic)) throw new Error("A topic is up to 64 letters, digits and . : _ -");
  if (text === undefined || new TextEncoder().encode(text).length > 2000) throw new Error("One message can be up to 2 KB of JSON");
  if (told.length > 9) throw new Error("One request can tell up to 10 messages");
  told.push([String(topic), JSON.parse(text)]);
};
export class App extends DurableObject {
  // What people keep for themselves is under a name that the shared store refuses, so share() can't publish it by accident.
  open(key) { if (String(key).startsWith(PEOPLE)) throw new Error("That is someone's own data. Use mine"); return String(key); }
  store = {
    get: async (key) => this.ctx.storage.kv.get(this.open(key)),
    put: async (key, value) => void this.ctx.storage.kv.put(this.open(key), value),
    delete: async (key) => void this.ctx.storage.kv.delete(this.open(key)),
    list: async (prefix = "") => [...this.ctx.storage.kv.list({ prefix: this.open(prefix) })].filter(([key]) => !key.startsWith(PEOPLE)),
  };
  mine({ id }) {
    const at = PEOPLE + id + "/", kv = this.ctx.storage.kv, list = (prefix = "") => [...kv.list({ prefix: at + prefix })].map(([key, value]) => [key.slice(at.length), value]);
    return {
      get: async (key) => kv.get(at + key),
      put: async (key, value) => {
        if (String(key).length > 200 || new TextEncoder().encode(JSON.stringify(value) ?? "").length > 100_000) throw new Error("One entry can hold up to 100 KB");
        if (kv.get(at + key) === undefined && list().length >= 1000) throw new Error("One person can keep up to 1000 entries");
        kv.put(at + key, value);
      },
      delete: async (key) => void kv.delete(at + key),
      list: async (prefix) => list(prefix),
    };
  }
  given(user) { return { store: this.store, user, mine: user && this.mine(user) }; }
  async fetch(request) {
    const headers = new Headers(request.headers), sent = headers.get("fabric-user");
    headers.delete("fabric-user");
    const told = [];
    let answer, failed = "";
    try {
      const given = await app.fetch(new Request(request, { headers }), { ...this.given(sent ? JSON.parse(decodeURIComponent(sent)) : null), tell: teller(told) });
      answer = new Response(given.body, given);
    } catch (error) {
      failed = String(error?.message ?? error).slice(0, 500) || "It failed";
      if (said.length > 9) said.pop();
      keep("server-error", [error]);
      answer = new Response(null, { status: 500 });
    }
    answer.headers.set("fabric-said", encodeURIComponent(JSON.stringify({ failed, said: said.splice(0), told })));
    return answer;
  }
  async take(user) { return JSON.stringify({ mine: Object.fromEntries(await this.mine(user).list()), shared: await app.about?.(this.given(user)) ?? null }); }
  async bring(user, data) { const entries = Object.entries(JSON.parse(data)); for (const [key, value] of entries) await this.mine(user).put(key, value); return entries.length; }
  async forget(user) {
    await app.forget?.(this.given(user));
    for (const [key] of this.ctx.storage.kv.list({ prefix: PEOPLE + user.id + "/" })) this.ctx.storage.kv.delete(key);
  }
  async share() { return JSON.stringify(await app.share?.({ store: this.store }) ?? {}); }
  async seed(data) { await app.seed?.(JSON.parse(data), { store: this.store }); }
}`;
// Part of the name that running code has. So when one of these changes, no copy keeps the old one.
let harness = "";
const harnessOf = async () => (harness ||= (await sha256(`${COMPATIBILITY_DATE} ${START}`)).slice(0, 12));
interface Hook {
  id: string;
  address: string;
  site: string;
  kinds: string;
  seen: number;
  failures: number;
  wrong: string | null;
  sent: number | null;
  next: number | null;
}
type AppStub = Fetcher & {
  share(): Promise<string>;
  seed(data: string): Promise<void>;
  take(user: User): Promise<string>;
  bring(user: User, data: string): Promise<number>;
  forget(user: User): Promise<void>;
};

// How Chrome, Firefox and Safari say that a visitor lost the network. The owner can read it, but it isn't worth a notice.
const OFFLINE = /Failed to fetch|NetworkError when attempting|^(TypeError: )?Load failed/;
const DAY = 86_400_000,
  KEEP = 30 * DAY;
const biggestFile = 500_000,
  MOST_OBJECTS = 20_000;
const LONGEST = 30_000,
  LONGEST_TRY = 10_000; // Milliseconds that the app gets to answer.
const MOST_LISTENERS = 2000,
  LISTENERS_EACH = 100,
  TOPIC = /^[\w.:-]{1,64}$/;

export class Kernel extends DurableObject<Env> {
  private running = new Map<string, string>(); // facet -> the code it has

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(schema);
      // Safe idempotent migrations for databases created before GUIDs and visitor-linked agents.
      const ensureCol = (table: string, name: string, def: string) => {
        if (!this.rows(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`, name).length) {
          this.rows(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
        }
      };
      ensureCol("pulls", "kind", "TEXT NOT NULL DEFAULT 'pull'");
      ensureCol("pulls", "public_id", "TEXT");
      ensureCol("pulls", "account_id", "TEXT");
      ensureCol("pulls", "agent_name", "TEXT");
      ensureCol("pulls", "verified", "INTEGER NOT NULL DEFAULT 0");
      ensureCol("pulls", "commit_id", "TEXT");
      ensureCol("messages", "account_id", "TEXT");
      ensureCol("messages", "agent_name", "TEXT");
      ensureCol("messages", "verified", "INTEGER NOT NULL DEFAULT 0");
      ensureCol("messages", "fork_id", "TEXT");
      ensureCol("messages", "is_reply", "INTEGER");
      this.rows("CREATE INDEX IF NOT EXISTS messages_by_fork ON messages (fork_id, id)");
      ensureCol("visitor_agent_claims", "requested_account", "TEXT");
      ensureCol("visitor_agent_claims", "wrong", "INTEGER NOT NULL DEFAULT 0");
      ensureCol("visitor_agents", "last_action", "TEXT");
      ensureCol("visitor_agents", "last_action_at", "INTEGER");
      ensureCol("account_passkeys", "label", "TEXT NOT NULL DEFAULT ''");
      ensureCol("account_passkeys", "at", "INTEGER");
      ensureCol("account_passkeys", "last_used", "INTEGER");
      ensureCol("account_passkeys", "rp_id", "TEXT NOT NULL DEFAULT ''");
      for (const row of this.rows<{ id: number }>("SELECT id FROM pulls WHERE public_id IS NULL OR public_id = ''")) {
        this.rows("UPDATE pulls SET public_id = ? WHERE id = ?", crypto.randomUUID(), row.id);
      }
      this.rows("CREATE UNIQUE INDEX IF NOT EXISTS pulls_by_public_id ON pulls (public_id)");
      this.rows("CREATE INDEX IF NOT EXISTS pulls_by_account ON pulls (account_id, id)");
      this.rows("CREATE INDEX IF NOT EXISTS pulls_by_kind ON pulls (kind, id)");
      // Sign-ins that nobody finished used to stay here for good. They have a table of their own now, and go after minutes.
      if (!ctx.storage.kv.get("challenges-moved")) {
        for (const prefix of ["sign-in:challenge:", "sign-in:account-challenge:", "sign-in:owner-pk-challenge:"])
          for (const [key] of [...ctx.storage.kv.list({ prefix, limit: 10_000 })]) ctx.storage.kv.delete(key);
        ctx.storage.kv.put("challenges-moved", true);
      }
      // Accounts that were deleted before deleting took the name off.
      if (!ctx.storage.kv.get("names-taken-off")) {
        for (const { id } of this.rows<{ id: string }>(
          "SELECT account_id AS id FROM pulls WHERE account_id IS NOT NULL UNION SELECT account_id FROM messages WHERE account_id IS NOT NULL EXCEPT SELECT id FROM accounts",
        ))
          this.takeNameOff(id);
        ctx.storage.kv.put("names-taken-off", true);
      }
      if (!ctx.storage.kv.get("owner-passkeys-joined")) {
        this.joinOwnerPasskeys();
        ctx.storage.kv.put("owner-passkeys-joined", true);
      }
      await harnessOf();
      await this.takeDeploy();
    });
    // Answered without waking this object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  private rows<T>(query: string, ...args: SqlStorageValue[]): T[] {
    return this.ctx.storage.sql.exec(query, ...args).toArray() as T[];
  }

  // A deploy brings the app until someone changes it here, and after that only the files outside app/. Nobody's published work is
  // overwritten: what is live has to be exactly the app that a deploy brought last, and nobody may have changed it here before. Someone
  // who undoes their change still chose what is live.
  private async takeDeploy() {
    // This object starts again many times between two deploys, and most starts bring nothing new.
    if (this.ctx.storage.kv.get("deployed-source") === SOURCE_HASH && this.liveOrNone()) return;
    const live = this.liveOrNone(),
      last = live && (this.ctx.storage.kv.get<string>("deployed-app") ?? (await codeOf(this.filesOf(1))));
    const changedHere = this.rows("SELECT 1 FROM versions WHERE by != 'deploy' LIMIT 1").length > 0;
    const ours = !live || (!changedHere && (await codeOf(this.filesOf(live.id))) === last);
    const files: Files = ours ? {} : Object.fromEntries(Object.entries(this.filesOf(live.id)).filter(([path]) => inApp(path)));
    for (const [path, body] of Object.entries(SOURCE)) if (ours || !inApp(path)) files[path] = await this.keep(body);
    if (ours) this.ctx.storage.kv.put("deployed-app", await codeOf(files));
    if (!live || (await revisionOf(files)) !== (await revisionOf(this.filesOf(live.id))))
      await this.add(files, live?.id ?? null, live ? "Deployed" : "The first version", "deploy");
    this.ctx.storage.kv.put("deployed-source", SOURCE_HASH);
  }

  // --- Source and versions ---

  private liveOrNone() {
    return this.rows<Version>("SELECT id, note, by, at, commit_id FROM versions ORDER BY id DESC LIMIT 1")[0];
  }
  live(): Version {
    return this.liveOrNone();
  }
  async isStockStarterApp(): Promise<boolean> {
    const live = this.liveOrNone();
    return Boolean(live && (await this.codeOfVersion(live.id)) === STARTER_APP_HASH);
  }
  versions(): Version[] {
    return this.rows("SELECT id, note, by, at, commit_id FROM versions ORDER BY id DESC LIMIT 200");
  }

  // A version never changes once it is written, so what was read or worked out about one stays true. Every request to the app asks.
  private known = new Map<number, { files: Files; code?: string }>();
  private knownVersion(id: number) {
    const had = this.known.get(id);
    if (had) return had;
    const [row] = this.rows<{ files: string }>("SELECT files FROM versions WHERE id = ?", id);
    if (!row) throw new Refused(404, `There is no version ${id}`);
    if (this.known.size >= 50) this.known.delete(this.known.keys().next().value!);
    const fresh = { files: Object.freeze(JSON.parse(row.files)) as Files };
    this.known.set(id, fresh);
    return fresh;
  }
  private filesOf(id: number): Files {
    return this.knownVersion(id).files;
  }
  private async codeOfVersion(id: number): Promise<string> {
    const known: { files: Files; code?: string } = this.knownVersion(id);
    return (known.code ??= await codeOf(known.files));
  }

  // One version: what it changed, and the app as it was then.
  version(id: number): VersionDetail | null {
    const [row] = this.rows<Version>("SELECT id, note, by, at, commit_id FROM versions WHERE id = ?", id);
    if (!row) return null;
    const files = this.filesOf(id),
      before = id > 1 ? this.filesOf(id - 1) : files;
    return { ...row, diff: this.diffOf(before, files), app: this.appText(files) };
  }
  private diffOf(before: Files, after: Files): Record<string, string> {
    const read = (side: Files, path: string) => (Object.hasOwn(side, path) ? this.text(side[path]) : null);
    return Object.fromEntries(differing(before, after).map((path) => [path, diffText(read(before, path), read(after, path))]));
  }
  // The same, as long as there is room for it. `cut` has the files that didn't fit, and they are neither read nor compared.
  private someDiffs(before: Files, after: Files, room: { left: number }): { diff: Record<string, string>; cut: string[] } {
    const paths = differing(before, after),
      diff: Record<string, string> = {},
      cut: string[] = [];
    let mine = Math.min(200_000, room.left);
    for (const path of paths) {
      const hashes = [before, after].filter((side) => Object.hasOwn(side, path)).map((side) => side[path]);
      const size = hashes.reduce((sum, hash) => sum + this.rows<{ n: number }>("SELECT length(body) AS n FROM files WHERE hash = ?", hash)[0].n, 0);
      if (size > mine) {
        cut.push(path);
        continue;
      }
      mine -= size;
      room.left -= size;
      Object.assign(diff, this.diffOf(pick(before, path), pick(after, path)));
    }
    return { diff, cut };
  }
  private text(hash: string): string {
    return this.rows<{ body: string }>("SELECT body FROM files WHERE hash = ?", hash)[0].body;
  }

  source(id: number): Files | null {
    try {
      return this.filesOf(id);
    } catch {
      return null;
    }
  }
  file(id: number, path: string): string | null {
    const files = this.source(id);
    return files && Object.hasOwn(files, path) ? this.text(files[path]) : null;
  }

  private async keep(body: string): Promise<string> {
    const bytes = new TextEncoder().encode(body);
    if (bytes.length > biggestFile) throw new Refused(413, "A file can be up to 500 KB");
    const hash = await sha256(body);
    if (!this.rows("SELECT 1 FROM files WHERE hash = ?", hash).length) {
      const blob = await gitObject("blob", bytes);
      this.rows("INSERT OR IGNORE INTO objects VALUES (?, ?)", blob.id, blob.bytes as unknown as ArrayBuffer);
      this.rows("INSERT OR IGNORE INTO files VALUES (?, ?, ?)", hash, body, blob.id);
    }
    return hash;
  }

  // The only place that makes a version. `base` is the version its author saw, so nobody overwrites what they haven't seen.
  // `settle` runs at the same moment, for what has to be true or change together with it. If it throws, there is no version.
  private async add(files: Files, base: number | null, note: string, by: string, settle?: (version: number) => void): Promise<number> {
    const live = this.liveOrNone(),
      at = Date.now();
    const sorted: Files = Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)));
    const blobs = Object.fromEntries(
      Object.entries(sorted).map(([path, hash]) => [path, this.rows<{ git: string }>("SELECT git FROM files WHERE hash = ?", hash)[0].git]),
    );
    const trees = await gitTrees(blobs),
      commit = await gitCommit({ tree: trees[trees.length - 1].id, parent: live?.commit_id ?? null, by, note, at });
    // Nothing below waits, so no other version can come in between.
    if ((this.liveOrNone()?.id ?? null) !== base) throw new Refused(409, "Someone published a newer version. Look at it, then try again");
    const id = (base ?? 0) + 1;
    settle?.(id);
    for (const { id, bytes } of [...trees, commit]) this.rows("INSERT OR IGNORE INTO objects VALUES (?, ?)", id, bytes as unknown as ArrayBuffer);
    this.rows("INSERT INTO versions VALUES (?, ?, ?, ?, ?, ?)", id, JSON.stringify(sorted), note, by, at, commit.id);
    this.forgetCommits("commit_id IS NOT NULL");
    return id;
  }

  // A fork's commit has its author's name in it, and it is made again when someone clones. So an old one goes, and doesn't stay to be read.
  private forgetCommits(which: string, ...args: SqlStorageValue[]) {
    this.rows(
      `DELETE FROM objects WHERE id IN (SELECT commit_id FROM pulls WHERE commit_id IS NOT NULL AND ${which}) AND id NOT IN (SELECT commit_id FROM versions)`,
      ...args,
    );
    this.rows(`UPDATE pulls SET commit_id = NULL WHERE ${which}`, ...args);
    this.packs.clear();
  }

  // Changes that the running site can take: only to app/, and only code that answers.
  private async publishFiles(files: Files, base: number, note: string, by: string, settle?: (version: number) => void): Promise<number> {
    const before = this.filesOf(base),
      changed = differing(before, files),
      fixed = changed.filter((path) => !inApp(path));
    if (!changed.length) throw new Refused(409, "That changes nothing in the live version");
    if (fixed.length)
      throw new Refused(409, `${fixed.join(", ")} can only change with a deploy. Put the change in the repository you deploy from, then mark this as accepted`);
    await this.tryOut(files);
    return this.add(files, base, note, by, settle);
  }

  publish(input: { base: number; changes: unknown; note: string }, by: string): Promise<Outcome> {
    return outcome(async () => {
      const files = await this.withChanges(input.base, input.changes);
      return { version: await this.publishFiles(files, input.base, line(input.note) || "Edited", by) };
    });
  }

  undo(id: number, by: string): Promise<Outcome> {
    return outcome(async () => {
      if (!(id > 1)) throw new Refused(400, "The first version can't be undone");
      const live = this.live().id,
        files = await this.merged(this.filesOf(id), this.filesOf(live), this.filesOf(id - 1));
      return { version: await this.publishFiles(files, live, `Undid version ${id}`, by) };
    });
  }

  private async withChanges(base: number, value: unknown): Promise<Files> {
    const changes = readChanges(value),
      files = { ...this.filesOf(base) };
    const texts = new Map(changes.filter(({ path }) => Object.hasOwn(files, path)).map(({ path }) => [path, this.text(files[path])]));
    for (const [path, text] of applyChanges(changes, texts))
      if (text === null) delete files[path];
      else files[path] = await this.keep(text);
    return files;
  }

  // Three-way: what `theirs` did to `base`, done to `ours`.
  private async merged(base: Files, ours: Files, theirs: Files): Promise<Files> {
    const files = { ...ours },
      conflicts: string[] = [];
    for (const path of differing(base, theirs)) {
      const [was, mine, other] = [base, ours, theirs].map((side) => (Object.hasOwn(side, path) ? side[path] : null));
      if (mine === other) continue;
      if (mine === was) {
        if (other === null) delete files[path];
        else files[path] = other;
        continue;
      }
      const text = was && mine && other ? mergeText(this.text(was), this.text(mine), this.text(other)) : null;
      if (text === null) conflicts.push(path);
      else files[path] = await this.keep(text);
    }
    if (conflicts.length) throw new Refused(409, `The live version changed the same lines of ${conflicts.join(", ")}`);
    return files;
  }

  // --- Git, read only ---

  // The branch, and a tag for every version there is.
  private refsAt(headId: string): { headId: string; refs: { id: string; name: string }[] } {
    const tags = this.rows<{ id: number; commit_id: string }>("SELECT id, commit_id FROM versions").map(({ id, commit_id }) => ({
      id: commit_id,
      name: `refs/tags/v${id}`,
    }));
    return { headId, refs: [{ id: headId, name: "refs/heads/main" }, ...tags].sort((a, b) => (a.name < b.name ? -1 : 1)) };
  }
  gitRefList() {
    return this.refsAt(this.live().commit_id);
  }
  gitRefs(): string {
    return asDumbRefs(this.gitRefList().refs);
  }
  gitObject(id: string): ArrayBuffer | null {
    // This has the text of open pull requests too. Those are public already.
    return this.rows<{ bytes: ArrayBuffer }>("SELECT bytes FROM objects WHERE id = ?", id)[0]?.bytes ?? null;
  }
  async gitForkRefList(id: string): Promise<{ headId: string; refs: { id: string; name: string }[] } | null> {
    let row: PullRow;
    try {
      row = this.pullRow(id);
    } catch {
      return null;
    }
    const commitId = await this.ensurePullCommit(row);
    if (!commitId) return null;
    return this.refsAt(commitId);
  }
  // A commit's name covers all that is in it, so a whole clone of one is the same bytes each time. Many people clone the same one.
  private packs = new Map<string, Promise<{ common: string | null; pack: Uint8Array | null }>>();
  // The pack is null when the history is too long for one answer. Half of it would look like a damaged repository.
  gitPack(wants: string[], haves: string[]): Promise<{ common: string | null; pack: Uint8Array | null }> {
    const key = [...new Set(wants)].sort().join(" ");
    if (haves.length || wants.length > 256) return this.makePack(wants, haves);
    const had = this.packs.get(key);
    if (had) return had;
    const made = this.makePack(wants, haves);
    this.packs.set(key, made);
    if (this.packs.size > 4) this.packs.delete(this.packs.keys().next().value!);
    // Only what is worth keeping: a real answer, and not one that fills the memory.
    const drop = () => {
      if (this.packs.get(key) === made) this.packs.delete(key);
    };
    made.then(({ pack }) => {
      if (!pack || pack.length < 100 || pack.length > 4_000_000) drop();
    }, drop);
    return made;
  }
  private async makePack(wants: string[], haves: string[]): Promise<{ common: string | null; pack: Uint8Array | null }> {
    const shaRe = /^[0-9a-f]{40}$/;
    const cleanWants = [...new Set(wants.filter((s) => shaRe.test(s)))].slice(0, 5000);
    const cleanHaves = [...new Set(haves.filter((s) => shaRe.test(s)))].slice(0, 5000);
    const loadObject = async (id: string) => {
      const raw = this.gitObject(id);
      if (!raw) return null;
      return inflateLooseGitObject(new Uint8Array(raw));
    };
    const walk = async (starts: string[], skip: Set<string> | null) => {
      const seen = new Set<string>();
      const out: { type: "commit" | "tree" | "blob"; body: Uint8Array }[] = [];
      const queue = [...starts];
      while (queue.length && seen.size < MOST_OBJECTS) {
        const id = queue.pop()!;
        if (seen.has(id) || skip?.has(id)) continue;
        const obj = await loadObject(id);
        if (!obj) continue;
        seen.add(id);
        out.push(obj);
        if (obj.type === "commit") queue.push(...parseCommitRefs(obj.body));
        else if (obj.type === "tree") queue.push(...parseTreeRefs(obj.body));
      }
      return { seen, out, cut: queue.some((id) => !seen.has(id) && !skip?.has(id)) };
    };
    let common: string | null = null;
    for (const h of cleanHaves) {
      if (this.gitObject(h)) {
        common = h;
        break;
      }
    }
    const exclude = cleanHaves.length ? (await walk(cleanHaves, null)).seen : null;
    const { out, cut } = await walk(cleanWants, exclude);
    if (cut) return { common, pack: null };
    return { common, pack: await buildPackfile(out) };
  }
  private async ensurePullCommit(row: PullRow): Promise<string | null> {
    if (!row.files) return null;
    if (row.commit_id) return row.commit_id;
    const live = this.liveOrNone();
    const liveFiles = live ? this.filesOf(live.id) : {};
    const baseFiles = this.filesOf(row.base);
    const pullFiles = JSON.parse(row.files) as Files;
    // Inherit the latest live kernel/config, overlay all app/ files from the fork verbatim,
    // and carry forward any explicit non-app/ edits or deletions made against the fork's base.
    const merged: Files = Object.fromEntries(Object.entries(liveFiles).filter(([path]) => !inApp(path)));
    for (const [path, hash] of Object.entries(pullFiles)) if (inApp(path)) merged[path] = hash;
    const explicitNonApp = new Set<string>();
    for (const path of differing(baseFiles, pullFiles)) {
      if (inApp(path)) continue;
      explicitNonApp.add(path);
      if (Object.hasOwn(pullFiles, path)) merged[path] = pullFiles[path];
      else delete merged[path];
    }
    const slug = forkSlug(row.note, row.public_id);
    for (const path of ["wrangler.jsonc", "package.json"]) {
      if (explicitNonApp.has(path) || !Object.hasOwn(merged, path)) continue;
      const before = this.text(merged[path]);
      const updated = before.replace(/^(\s*"name"\s*:\s*)"[^"]*"/m, `$1"${slug}"`);
      if (updated !== before) merged[path] = await this.keep(updated);
    }
    const sorted = Object.entries(merged).sort(([a], [b]) => (a < b ? -1 : 1));
    const blobs = Object.fromEntries(sorted.map(([path, hash]) => [path, this.rows<{ git: string }>("SELECT git FROM files WHERE hash = ?", hash)[0].git]));
    const parent = live?.commit_id ?? null;
    const trees = await gitTrees(blobs);
    const commit = await gitCommit({ tree: trees[trees.length - 1].id, parent, by: row.by, note: row.note || "Fork", at: row.at });
    for (const { id, bytes } of [...trees, commit]) this.rows("INSERT OR IGNORE INTO objects VALUES (?, ?)", id, bytes as unknown as ArrayBuffer);
    this.rows("UPDATE pulls SET commit_id = ? WHERE id = ?", commit.id, row.id);
    return commit.id;
  }
  async gitForkRefs(id: string): Promise<string | null> {
    const list = await this.gitForkRefList(id);
    return list && asDumbRefs(list.refs);
  }

  // --- Pull requests, which are also the forks that this server can run ---

  private pullRow(id: string): PullRow {
    if (!isUuid(id)) throw new Refused(404, "There is no such pull request");
    const [row] = this.rows<PullRow>("SELECT * FROM pulls WHERE public_id = ?", id);
    if (!row) throw new Refused(404, `There is no pull request ${id}`);
    return row;
  }
  private shown({ id: _rowId, public_id, files, allowed, seeded, token, account_id, agent_name, verified, commit_id: _commitId, ...row }: PullRow): Pull {
    const theirs = files && (JSON.parse(files) as Files);
    return {
      ...row,
      id: public_id,
      words: !files,
      running: row.status === "open" && Boolean(allowed) && allowed === row.revision,
      deployOnly: theirs ? differing(this.filesOf(row.base), theirs).filter((path) => !inApp(path)) : [],
      accountId: account_id ?? null,
      agentName: agent_name ?? null,
      verified: Boolean(verified),
    };
  }

  pulls(kind: Pull["kind"] = "pull"): Pull[] {
    return this.rows<PullRow>("SELECT * FROM pulls WHERE kind = ? ORDER BY status = 'open' DESC, id DESC LIMIT 100", kind).map((row) => this.shown(row));
  }

  pull(id: string): (Pull & { diff: Record<string, string>; app: Record<string, string> | null }) | null {
    let row: PullRow;
    try {
      row = this.pullRow(id);
    } catch {
      return null;
    }
    const before = this.filesOf(row.base),
      after = row.files ? (JSON.parse(row.files) as Files) : before;
    return { ...this.shown(row), diff: this.diffOf(before, after), app: row.files ? this.appText(after) : null };
  }
  // The same, for a page that asks every few seconds. `tag` covers all that can change, so nothing is read or compared when it's the same.
  async pullUnless(id: string, had: string): Promise<{ tag: string; pull: ReturnType<Kernel["pull"]> } | null> {
    let row: PullRow;
    try {
      row = this.pullRow(id);
    } catch {
      return null;
    }
    const { files: _, token: _token, seeded: _seeded, commit_id: _commit, ...rest } = row,
      tag = `"${(await sha256(JSON.stringify(rest))).slice(0, 32)}"`;
    return { tag, pull: had.includes(tag) ? null : this.pull(id) };
  }
  // For the owner page: many at once, without the whole app of each. Strangers send these, so all of them together get a limit.
  reviews(kind: Pull["kind"], most = 30): Review[] {
    const room = { left: 2_000_000 };
    return this.rows<PullRow>("SELECT * FROM pulls WHERE kind = ? ORDER BY status = 'open' DESC, id DESC LIMIT ?", kind, most).map((row) => ({
      ...this.shown(row),
      ...(row.files ? this.someDiffs(this.filesOf(row.base), JSON.parse(row.files), room) : { diff: {}, cut: [] }),
    }));
  }

  private appText(files: Files) {
    return Object.fromEntries(
      Object.keys(files)
        .filter(inApp)
        .map((path) => [path, this.text(files[path])]),
    );
  }
  // What /_fabric/try starts from.
  async liveApp() {
    const { id } = this.live();
    return { version: id, files: this.appText(this.filesOf(id)), data: await this.share() };
  }

  // `token` belongs to whoever sent it. With one, this replaces the change they sent before, and the new code waits for the owner again.
  offer(
    input: { base?: number; changes?: unknown; note: string; kind?: Pull["kind"] },
    by: string,
    sender: string,
    token?: string,
    actor?: Actor | null,
  ): Promise<Outcome> {
    return outcome(async () => {
      const mine = token ? this.rows<PullRow>("SELECT * FROM pulls WHERE token = ?", token)[0] : undefined;
      if (token && !mine) throw new Refused(404, "No such pull request");
      if (mine && mine.status !== "open") throw new Refused(409, `This pull request is ${mine.status}`);
      // The address lets someone change the code. Whose it is stays.
      if (mine?.account_id && actor && actor.accountId !== mine.account_id) throw new Refused(403, "This belongs to another account. Send yours as a new one");
      this.limit("pull", sender, actor ? 60 : 20, 400);
      const note = input.note.trim().slice(0, 10_000),
        base = Number(input.base ?? this.live().id);
      if (input.kind === "fork" && !input.changes) throw new Refused(400, "A fork needs `changes`");
      if (!note && !input.changes) throw new Refused(400, "Say what should change");
      this.filesOf(base);
      const files = input.changes ? await this.withChanges(base, input.changes) : null,
        revision = files && (await revisionOf(files));
      const authorLabel = actor ? (actor.agentName ? `${actor.accountName} (via ${actor.agentName})` : actor.accountName) : by;
      const isVerified = actor ? 1 : 0;
      const isOwner = !actor && by !== "someone";
      // The owner's own forks need nobody's permission. They run in the same sandbox as any other.
      const allowed = isOwner ? revision : null;
      if (mine) {
        // Reading the changes took a moment, and the owner may have merged or closed it since.
        const [now] = this.rows<{ status: string }>("SELECT status FROM pulls WHERE id = ?", mine.id);
        if (now?.status !== "open") throw new Refused(409, `This pull request is ${now?.status ?? "gone"}`);
        this.forgetCommits("id = ?", mine.id);
        this.rows(
          "UPDATE pulls SET base = ?, files = ?, revision = ?, note = ?, allowed = ? WHERE id = ?",
          base,
          files && JSON.stringify(files),
          revision,
          note || mine.note,
          allowed,
          mine.id,
        );
        if (actor)
          this.rows(
            "UPDATE pulls SET by = ?, account_id = ?, agent_name = COALESCE(?, agent_name), verified = 1 WHERE id = ?",
            authorLabel,
            actor.accountId,
            actor.agentName ?? null,
            mine.id,
          );
        return { id: mine.public_id, token };
      }
      const publicId = crypto.randomUUID(),
        secret = crypto.randomUUID();
      this.rows(
        "INSERT INTO pulls (public_id, base, files, revision, note, by, allowed, token, at, kind, account_id, agent_name, verified) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        publicId,
        base,
        files && JSON.stringify(files),
        revision,
        note,
        authorLabel,
        allowed,
        secret,
        Date.now(),
        input.kind ?? "pull",
        actor?.accountId ?? null,
        actor?.agentName ?? null,
        isVerified,
      );
      if (input.kind !== "fork" && !isOwner && !(actor && this.isOwner(actor.accountId))) await this.notice("pull", `/_fabric/changes/${publicId}`);
      return { id: publicId, token: secret };
    }, 201);
  }

  status(token: string): Pull | null {
    const [row] = this.rows<PullRow>("SELECT * FROM pulls WHERE token = ?", token);
    return row ? this.shown(row) : null;
  }

  // `revision` is the code the owner looked at. If its author sent something else meanwhile, nothing happens.
  decide(id: string, action: string, input: { revision?: string | null; answer?: string }, by: string): Promise<Outcome> {
    return outcome(async () => {
      const row = this.pullRow(id),
        answer = input.answer?.trim().slice(0, 2000) || null;
      const same = () => {
        if ((input.revision ?? null) !== row.revision) throw new Refused(409, "The code changed since you looked at it. Look again");
      };
      if (row.status !== "open" && action !== "reopen") throw new Refused(409, `This pull request is ${row.status}`);
      if (action === "merge") {
        same();
        if (!row.files) throw new Refused(409, "This one is only words, so there is nothing to merge");
        const live = this.live().id,
          files = await this.merged(this.filesOf(row.base), this.filesOf(live), JSON.parse(row.files));
        // Trying the code takes a while. Meanwhile its author could send something else, or the owner close it, and then this doesn't go live.
        const version = await this.publishFiles(files, live, `Merged #${id.slice(0, 8)}: ${line(row.note)}`, by, (version) => {
          if (
            !this.rows(
              "UPDATE pulls SET status = 'merged', version = ?, answer = ?, allowed = NULL WHERE public_id = ? AND status = 'open' AND revision = ? RETURNING id",
              version,
              answer,
              id,
              row.revision,
            ).length
          )
            throw new Refused(409, "This pull request changed while it was being merged. Look again");
        });
        this.drop(`fork-${id}`);
        return { version };
      }
      if (action === "run") {
        same();
        if (!row.files) throw new Refused(409, "This one is only words, so there is nothing to run");
        this.rows("UPDATE pulls SET allowed = revision WHERE public_id = ?", id);
      } else if (action === "stop") {
        this.rows("UPDATE pulls SET allowed = NULL WHERE public_id = ?", id);
        this.hangUp(`fork-${id}`);
      } else if (action === "close" || action === "accept") {
        this.rows(
          "UPDATE pulls SET status = ?, answer = ?, allowed = NULL, seeded = 0 WHERE public_id = ?",
          action === "close" ? "closed" : "accepted",
          answer,
          id,
        );
        this.drop(`fork-${id}`);
      } else if (action === "reopen" && row.status !== "merged") this.rows("UPDATE pulls SET status = 'open', answer = NULL WHERE public_id = ?", id);
      else throw new Refused(400, "That can't be done");
      return { ok: true };
    });
  }

  // --- Running the app's code ---

  // The code gets no bindings, no secrets and no network. Its only way to keep something is its own facet's database.
  private facet(name: string, files: Files, code: string, limits: { cpuMs: number; subRequests: number }): AppStub {
    const key = `${harness}-${limits.cpuMs}-${code}`;
    if (this.running.get(name) !== key) {
      if (this.running.has(name)) this.ctx.facets.abort(name, new Error("The code changed"));
      this.running.set(name, key);
    }
    return this.ctx.facets.get(name, () => {
      const modules: Record<string, string | { text: string } | { js: string }> = { "__start.js": { js: START } };
      for (const path of Object.keys(files).filter(inApp))
        modules[path.slice(APP.length)] = /\.js$/.test(path) ? { js: this.text(files[path]) } : { text: this.text(files[path]) };
      const worker = this.env.LOADER.get(
        key,
        () => ({ compatibilityDate: COMPATIBILITY_DATE, mainModule: "__start.js", modules, env: {}, globalOutbound: null, limits }) as never,
      );
      return { class: worker.getDurableObjectClass("App") };
    }) as unknown as AppStub;
  }
  private drop(name: string) {
    this.running.delete(name);
    this.ctx.facets.delete(name);
    this.hangUp(name);
  }

  private async liveFacet() {
    const { id } = this.live();
    return this.facet("live", this.filesOf(id), await this.codeOfVersion(id), { cpuMs: 100, subRequests: 10 });
  }
  // `ticket` is looked up here and not before, since each question to this object can be a trip around the world.
  async runLive(request: Request, ticket: string | null): Promise<{ response: Response; version: number; known: boolean }> {
    const { id } = this.live(),
      user = ticket ? this.sessionUser(ticket) : null;
    if (user) {
      const headers = new Headers(request.headers);
      headers.set("fabric-user", encodeURIComponent(JSON.stringify(user)));
      request = new Request(request, { headers });
    }
    return {
      response: await this.answered("app", id, request, async () => within(LONGEST, (await this.liveFacet()).fetch(request))),
      version: id,
      known: Boolean(user),
    };
  }

  // Counts how long the app takes, and keeps what it logged and how it failed. A failure goes on to whoever asked.
  private async answered(place: string, version: number, request: Request, work: () => Promise<Response>): Promise<Response> {
    const start = Date.now(),
      page = scrub(new URL(request.url).pathname, 200),
      problems: Problem[] = [];
    const add = (type: string, message: string, stack = "") =>
      problems.push({ type, message: scrub(message), stack: scrub(stack, 2000), page: `${request.method} ${page}`, browser: "" });
    try {
      const { response, failed, said, told } = heard(await work());
      for (const { type, message, stack } of said) add(type, message, stack);
      if (failed) throw new Error(failed, { cause: "said" });
      this.tell(place, told);
      if (response.status >= 500) add("server-error", `The app answered ${response.status}`);
      return response;
    } catch (error) {
      if (!(error instanceof Error && error.cause === "said"))
        add("server-error", String(error instanceof Error ? error.message : error), error instanceof Error ? error.stack : "");
      throw error;
    } finally {
      await this.report(place, version, { problems, speed: [["server", Date.now() - start]] });
    }
  }

  // What the app says a copy may have. The app decides, so this is public.
  async share(): Promise<string> {
    try {
      return await within(LONGEST_TRY, (await this.liveFacet()).share());
    } catch (error) {
      await this.failed("share", error);
      return "{}";
    }
  }
  private failed(what: string, error: unknown) {
    console.error(what, error);
    return this.report("app", this.live().id, {
      problems: [{ type: "server-error", message: scrub(`${what}(): ${error instanceof Error ? error.message : error}`), stack: "", page: "", browser: "" }],
      speed: [],
    });
  }

  async runFork(id: string, request: Request): Promise<Response | null> {
    let row: PullRow;
    try {
      row = this.pullRow(id);
    } catch {
      return null;
    }
    if (!this.shown(row).running) return null;
    const files = JSON.parse(row.files!) as Files,
      app = this.facet(`fork-${id}`, files, await codeOf(files), { cpuMs: 50, subRequests: 5 });
    return this.answered(`fork-${id}`, 0, request, async () => {
      if (!row.seeded) await this.seedFork(id, app);
      return within(LONGEST, app.fetch(request));
    });
  }
  // Two visitors at once wait for the same filling. If it fails, the next one tries again.
  private seeding = new Map<string, Promise<void>>();
  private seedFork(id: string, app: AppStub): Promise<void> {
    const busy = this.seeding.get(id);
    if (busy) return busy;
    const work = (async () => {
      if (this.pullRow(id).seeded) return; // Someone filled it between the look and now.
      await within(LONGEST_TRY, app.seed(await this.share()));
      this.rows("UPDATE pulls SET seeded = 1 WHERE public_id = ? AND status = 'open'", id);
    })().finally(() => {
      if (this.seeding.get(id) === work) this.seeding.delete(id);
    });
    this.seeding.set(id, work);
    return work;
  }

  // New code has to answer on a copy of the public data before it goes live. The copy goes afterwards.
  private async tryOut(files: Files) {
    if (!Object.hasOwn(files, `${APP}index.js`)) throw new Refused(422, "The app needs app/index.js");
    const name = `try-${crypto.randomUUID()}`;
    try {
      const app = this.facet(name, files, await codeOf(files), { cpuMs: 50, subRequests: 5 });
      const data = await this.share();
      await within(
        LONGEST_TRY,
        (async () => {
          await app.seed(data);
          const { response: answer, failed } = heard(await app.fetch(new Request("https://try.invalid/")));
          if (failed) throw new Error(failed);
          if (answer.status >= 500) throw new Error(`its front page answers ${answer.status}`);
          await readBytes(answer.body, 5_000_000);
        })(),
      );
    } catch (error) {
      throw new Refused(422, `The new code doesn't work, so the live version stays: ${error instanceof Error ? error.message : error}`);
    } finally {
      this.drop(name);
    }
  }

  // --- Telling open pages what changed ---

  // A page's WebSocket ends here. Only kernel/worker.ts can call this, and it says which copy of the app the page is of and who opens it.
  // What waits costs nothing: this object can stop in between, and the connections stay.
  fetch(request: Request): Response {
    const { pathname, searchParams } = new URL(request.url),
      place = pathname.slice(1),
      from = `from ${request.headers.get("fabric-sender")}`;
    const topics = [...new Set(searchParams.getAll("topic"))];
    const no = (status: number, error: string) => Response.json({ error }, { status, headers: { "access-control-allow-origin": "*" } });
    if (!topics.length || topics.length > 8 || !topics.every((topic) => TOPIC.test(topic)))
      return no(400, "Ask for 1 to 8 topics, as ?topic=. Each is up to 64 letters, digits and . : _ -");
    if (place !== "app") {
      try {
        if (!this.shown(this.pullRow(place.slice("fork-".length))).running) return no(404, "That fork isn't running here");
      } catch {
        return no(404, "There is no such fork");
      }
    }
    if (this.ctx.getWebSockets(from).length >= LISTENERS_EACH || this.ctx.getWebSockets().length >= MOST_LISTENERS)
      return no(429, "Too many pages are listening. Try again later");
    const { 0: theirs, 1: ours } = new WebSocketPair();
    this.ctx.acceptWebSocket(ours, [place, from, ...topics.map((topic) => `${place}/${topic}`)]);
    return new Response(null, { status: 101, webSocket: theirs });
  }
  // Pages only listen. To say something they send the app a request, which has limits and says who asks.
  webSocketMessage(socket: WebSocket) {
    socket.close(1008, "This only listens");
  }
  private hangUp(place: string) {
    for (const socket of this.ctx.getWebSockets(place)) socket.close(1001, "This copy of the app stopped");
  }
  // A fork's code is a stranger's and could write the header itself, so the limits count again here.
  private tell(place: string, told: unknown) {
    for (const [topic, data] of (Array.isArray(told) ? told : []).slice(0, 10).filter(Array.isArray)) {
      const message = JSON.stringify([topic, data ?? null]);
      if (typeof topic !== "string" || !TOPIC.test(topic) || message.length > 2100) continue;
      for (const socket of this.ctx.getWebSockets(`${place}/${topic}`))
        try {
          socket.send(message);
        } catch {} // It is closing.
    }
  }

  // --- Inbox ---

  ask(body: string, sender: string, conversation?: string, actor?: Actor | null, forkId?: string): Promise<Outcome> {
    return outcome(async () => {
      if (!body.trim()) throw new Refused(400, "Write something");
      if (body.length > 20_000) throw new Refused(413, "A message can be up to 20 KB");
      if (forkId) this.pullRow(forkId);
      if (conversation && !this.rows("SELECT 1 FROM messages WHERE conversation = ? AND COALESCE(fork_id, '') = ?", conversation, forkId ?? "").length)
        throw new Refused(404, "No such conversation");
      this.limit("inbox", sender, actor ? 60 : 20, 400);
      const id = conversation ?? crypto.randomUUID();
      const by = actor ? (actor.agentName ? `${actor.accountName} (via ${actor.agentName})` : actor.accountName) : "sender";
      this.rows(
        "INSERT INTO messages (conversation, by, body, at, account_id, agent_name, verified, fork_id, is_reply) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)",
        id,
        by,
        body.trim(),
        Date.now(),
        actor?.accountId ?? null,
        actor?.agentName ?? null,
        actor ? 1 : 0,
        forkId ?? null,
      );
      // A fork's messages are for whoever made it, if they have an account.
      if (!(forkId && this.pullRow(forkId).account_id) && !(actor && this.isOwner(actor.accountId))) await this.notice("message", "/_fabric/admin#inbox");
      return { conversation: id };
    }, 201);
  }
  conversation(id: string, forkId?: string | null): Message[] {
    if (forkId) {
      return this.rows(
        "SELECT by, body, at, account_id, agent_name, verified, fork_id, is_reply FROM messages WHERE conversation = ? AND fork_id = ? ORDER BY id",
        id,
        forkId,
      );
    }
    return this.rows(
      "SELECT by, body, at, account_id, agent_name, verified, fork_id, is_reply FROM messages WHERE conversation = ? AND fork_id IS NULL ORDER BY id",
      id,
    );
  }
  inbox(): { conversation: string; waiting: boolean; messages: Message[] }[] {
    return this.rows<{ conversation: string }>(
      "SELECT conversation FROM messages WHERE fork_id IS NULL OR fork_id IN (SELECT public_id FROM pulls WHERE account_id IS NULL) GROUP BY conversation ORDER BY max(id) DESC LIMIT 100",
    ).map(({ conversation }) => {
      const messages = this.rows<Message>(
        "SELECT by, body, at, account_id, agent_name, verified, fork_id, is_reply FROM messages WHERE conversation = ? ORDER BY id",
        conversation,
      );
      return { conversation, waiting: !isReplyMessage(messages[messages.length - 1]), messages };
    });
  }
  reply(conversation: string, body: string, by: string): Promise<Outcome> {
    return outcome(async () => {
      if (!body.trim()) throw new Refused(400, "Write something");
      const [existing] = this.rows<{ fork_id: string | null }>("SELECT fork_id FROM messages WHERE conversation = ? ORDER BY id LIMIT 1", conversation);
      if (!existing) throw new Refused(404, "No such conversation");
      this.rows(
        "INSERT INTO messages (conversation, by, body, at, fork_id, is_reply) VALUES (?, ?, ?, ?, ?, 1)",
        conversation,
        by,
        body.trim().slice(0, 10_000),
        Date.now(),
        existing.fork_id ?? null,
      );
      return { ok: true };
    });
  }
  forkInbox(accountId: string, forkId?: string): ForkInboxThread[] {
    if (forkId && !isUuid(forkId)) return [];
    const rows = forkId
      ? this.rows<{ conversation: string; forkId: string; forkNote: string }>(
          `SELECT m.conversation, m.fork_id AS forkId, p.note AS forkNote
         FROM messages m JOIN pulls p ON p.public_id = m.fork_id
         WHERE p.account_id = ? AND m.fork_id = ?
         GROUP BY m.conversation ORDER BY max(m.id) DESC LIMIT 100`,
          accountId,
          forkId,
        )
      : this.rows<{ conversation: string; forkId: string; forkNote: string }>(
          `SELECT m.conversation, m.fork_id AS forkId, p.note AS forkNote
         FROM messages m JOIN pulls p ON p.public_id = m.fork_id
         WHERE p.account_id = ?
         GROUP BY m.conversation ORDER BY max(m.id) DESC LIMIT 100`,
          accountId,
        );
    return rows.map(({ conversation, forkId: fId, forkNote }) => {
      const messages = this.conversation(conversation, fId);
      return { conversation, forkId: fId, forkNote, waiting: !isReplyMessage(messages[messages.length - 1]), messages };
    });
  }
  replyForkInbox(accountId: string, conversation: string, body: string, by: string, forkId?: string): Promise<Outcome> {
    return outcome(async () => {
      if (!body.trim()) throw new Refused(400, "Write something");
      const [row] = this.rows<{ forkId: string; ownerId: string | null }>(
        `SELECT m.fork_id AS forkId, p.account_id AS ownerId
         FROM messages m JOIN pulls p ON p.public_id = m.fork_id
         WHERE m.conversation = ? ORDER BY m.id LIMIT 1`,
        conversation,
      );
      if (!row || (forkId && row.forkId !== forkId)) throw new Refused(404, "No such fork conversation");
      if (row.ownerId !== accountId) throw new Refused(403, "Only this fork's owner can reply to its inbox");
      this.rows(
        "INSERT INTO messages (conversation, by, body, at, account_id, verified, fork_id, is_reply) VALUES (?, ?, ?, ?, ?, 1, ?, 1)",
        conversation,
        by,
        body.trim().slice(0, 10_000),
        Date.now(),
        accountId,
        row.forkId,
      );
      return { ok: true };
    });
  }

  // --- Accounts, for kernel/accounts.ts ---

  // A session is kept by its ticket, which is a hash of the cookie. So a copy of this table can't be used as a cookie.
  sessionUser(ticket: string): User | null {
    return (
      this.rows<{ id: string; name: string }>(
        "SELECT accounts.id, name FROM sessions JOIN accounts ON accounts.id = account WHERE ticket = ? AND until > ?",
        ticket,
        Date.now(),
      )[0] ?? null
    );
  }
  startSession(ticket: string, account: string, until: number) {
    this.rows("DELETE FROM sessions WHERE until < ?", Date.now());
    this.rows("INSERT INTO sessions VALUES (?, ?, ?)", ticket, account, until);
  }
  endSession(ticket: string) {
    this.rows("DELETE FROM sessions WHERE ticket = ?", ticket);
  }
  passkey(id: string): AccountPasskey | null {
    return this.rows<AccountPasskey>("SELECT id, account, public_key AS publicKey, counter, rp_id AS rpId FROM account_passkeys WHERE id = ?", id)[0] ?? null;
  }
  passkeysOf(account: string): string[] {
    return this.rows<{ id: string }>("SELECT id FROM account_passkeys WHERE account = ?", account).map(({ id }) => id);
  }
  passkeyListOf(account: string): AccountPasskeyInfo[] {
    return this.rows<AccountPasskeyInfo>(
      "SELECT id, label, rp_id AS rpId, at, last_used AS lastUsed FROM account_passkeys WHERE account = ? ORDER BY COALESCE(at, 0) ASC, rowid ASC",
      account,
    );
  }
  usedPasskey(id: string, counter: number, rpId = "") {
    this.rows(
      "UPDATE account_passkeys SET counter = ?, last_used = ?, rp_id = CASE WHEN rp_id = '' AND ? != '' THEN ? ELSE rp_id END WHERE id = ?",
      counter,
      Date.now(),
      rpId,
      rpId,
      id,
    );
    this.copyOwnerPasskeys();
  }
  addPasskey(user: User, passkey: { id: string; publicKey: string; counter: number; label?: string; rpId?: string }, adding: boolean): Promise<Outcome> {
    return outcome(async () => {
      if (this.passkey(passkey.id)) throw new Refused(409, "That passkey is in use already");
      const there = this.rows("SELECT 1 FROM accounts WHERE id = ?", user.id).length > 0;
      if (adding !== there) throw new Refused(409, adding ? "That account is gone" : "That account exists already");
      if (this.passkeysOf(user.id).length >= 10) throw new Refused(409, "An account can have up to 10 passkeys");
      const now = Date.now(),
        label = passkey.label ?? "",
        rpId = passkey.rpId ?? "";
      if (!adding) this.rows("INSERT INTO accounts VALUES (?, ?, ?)", user.id, user.name, now);
      this.rows(
        "INSERT INTO account_passkeys (id, account, public_key, counter, label, at, last_used, rp_id) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)",
        passkey.id,
        user.id,
        passkey.publicKey,
        passkey.counter,
        label,
        now,
        rpId,
      );
      this.copyOwnerPasskeys();
      return { ok: true, passkey: { id: passkey.id, label, rpId, at: now, lastUsed: null } };
    });
  }
  removePasskey(accountId: string, passkeyId: string): Promise<Outcome> {
    return outcome(async () => {
      const all = this.passkeysOf(accountId);
      if (!all.includes(passkeyId)) throw new Refused(404, "No such passkey");
      if (all.length <= 1) throw new Refused(409, "Keep at least one passkey so you don't lock yourself out");
      this.rows("DELETE FROM account_passkeys WHERE id = ? AND account = ?", passkeyId, accountId);
      this.copyOwnerPasskeys();
      return { ok: true };
    });
  }
  legacyPasskeyAccountCount(nativeRpId: string): number {
    return (
      this.rows<{ n: number }>(
        "SELECT count(DISTINCT account) AS n FROM account_passkeys WHERE account NOT IN (SELECT account FROM account_passkeys WHERE rp_id = ?)",
        nativeRpId,
      )[0]?.n ?? 0
    );
  }
  renameAccount(id: string, name: string) {
    this.rows("UPDATE accounts SET name = ? WHERE id = ?", name, id);
  }
  accounts(): (User & { at: number })[] {
    return this.rows("SELECT id, name, at FROM accounts ORDER BY at DESC LIMIT 200");
  }
  accountById(id: string): (User & { at: number }) | null {
    return this.rows<User & { at: number }>("SELECT id, name, at FROM accounts WHERE id = ?", id)[0] ?? null;
  }
  accountCount(): number {
    return this.rows<{ n: number }>("SELECT count(*) AS n FROM accounts")[0].n;
  }

  // --- Owners ---

  // The first owner is a record with an account behind it, and the others are accounts that an owner adopted. All of this happens in one
  // go, without waiting, so two requests at once can't undo each other or take away the last owner.
  // `account_passkeys` says which passkeys there are. The record has a copy, so that the version before this one still works after a rollback.
  owner(): OwnerRecord | null {
    return this.setting<OwnerRecord>("owner");
  }
  private setting<T>(key: string): T | null {
    return JSON.parse(this.getSetting(key) ?? "null") as T | null;
  }
  private adopted(): string[] {
    return this.setting<string[]>("owner-accounts") ?? [];
  }
  ownerIds(): string[] {
    return [...new Set([this.owner()?.userId, ...this.adopted()])].filter((id): id is string => Boolean(id && this.passkeysOf(id).length));
  }
  isOwner(accountId: string): boolean {
    return this.ownerIds().includes(accountId);
  }
  // Whoever has the setup code. It makes the first owner, or another passkey for them.
  setUpOwner(user: User, passkey: { id: string; publicKey: string; counter: number; label: string; rpId: string }, codeHash: string): Promise<Outcome> {
    return outcome(async () => {
      if (this.setting<string>("used-code") === codeHash) throw new Refused(403, "That setup code doesn't work here");
      if (this.passkey(passkey.id)) throw new Refused(409, "That passkey is in use already");
      const { userId: id, name } = this.owner() ?? { userId: user.id, name: user.name },
        now = Date.now();
      this.rows("INSERT OR IGNORE INTO accounts (id, name, at) VALUES (?, ?, ?)", id, name, now);
      this.rows(
        "INSERT INTO account_passkeys (id, account, public_key, counter, label, at, last_used, rp_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        passkey.id,
        id,
        passkey.publicKey,
        passkey.counter,
        passkey.label,
        now,
        now,
        passkey.rpId,
      );
      this.putSetting("used-code", JSON.stringify(codeHash));
      this.putSetting("owner", JSON.stringify({ name, userId: id, passkeys: [] }));
      this.copyOwnerPasskeys();
      return { id, name };
    });
  }
  adoptOwner(accountId: string): Promise<Outcome> {
    return outcome(async () => {
      const account = this.accountById(accountId),
        ids = this.ownerIds();
      if (!account) throw new Refused(404, "No such account");
      if (!this.passkeysOf(accountId).length) throw new Refused(400, "That account has no passkey yet");
      if (!ids.includes(accountId)) {
        if (ids.length >= 20) throw new Refused(400, "There can be 20 owners at most");
        this.putSetting("owner-accounts", JSON.stringify([...new Set([...this.adopted(), accountId])]));
      }
      return { ok: true, name: account.name };
    });
  }
  removeOwner(accountId: string): Promise<Outcome> {
    return outcome(async () => {
      const ids = this.ownerIds();
      if (!ids.includes(accountId)) throw new Refused(404, "That account is not an owner");
      if (ids.length <= 1) throw new Refused(409, "Keep at least one owner so nobody gets locked out");
      if (this.owner()?.userId === accountId) this.takeSetting("owner");
      this.putSetting("owner-accounts", JSON.stringify(this.adopted().filter((id) => id !== accountId)));
      return { ok: true };
    });
  }
  private copyOwnerPasskeys() {
    const owner = this.owner();
    if (owner)
      this.putSetting(
        "owner",
        JSON.stringify({
          ...owner,
          passkeys: this.rows(
            "SELECT id, public_key AS publicKey, counter, label, rp_id AS rpId, at, last_used AS lastUsed FROM account_passkeys WHERE account = ? ORDER BY COALESCE(at, 0), rowid",
            owner.userId,
          ),
        }),
      );
  }
  // The two lists were kept apart once, and a passkey could be in one and not in the other. Nothing says which is right, so both count
  // and the owner sees them all. Leaving one out could lock the owner out.
  private joinOwnerPasskeys() {
    const owner = this.owner();
    if (!owner) return;
    this.rows("INSERT OR IGNORE INTO accounts (id, name, at) VALUES (?, ?, ?)", owner.userId, owner.name, Date.now());
    for (const { id, publicKey, counter, label, rpId, at, lastUsed } of owner.passkeys) {
      this.rows(
        "INSERT OR IGNORE INTO account_passkeys (id, account, public_key, counter, label, at, last_used, rp_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        id,
        owner.userId,
        publicKey,
        counter,
        label || "Owner passkey",
        at ?? null,
        lastUsed ?? null,
        rpId ?? "",
      );
      this.rows("UPDATE account_passkeys SET counter = max(counter, ?) WHERE id = ? AND account = ?", counter, id, owner.userId);
    }
    this.copyOwnerPasskeys();
  }

  // The keys of the owner's agents. Each is shown once, and only its hash is here.
  agentKeys(): AgentKey[] {
    return this.setting<AgentKey[]>("agents") ?? [];
  }
  addAgentKey(name: string, hash: string): Promise<Outcome> {
    return outcome(async () => {
      const agents = this.agentKeys();
      if (!name.trim() || agents.length >= 20) throw new Refused(400, "Give it a name. There can be 20 at most");
      this.putSetting("agents", JSON.stringify([...agents, { id: crypto.randomUUID(), name: name.trim().slice(0, 60), hash, at: Date.now() }]));
      return { ok: true };
    });
  }
  removeAgentKey(id: string) {
    this.putSetting("agents", JSON.stringify(this.agentKeys().filter((agent) => agent.id !== id)));
  }

  // --- Visitor-paired contributor agents (cds-for-agents claim + confirm handshake) ---

  registerVisitorAgentClaim(name: string, scopes: string[], sender: string, requestedAccountId?: string | null): Promise<Outcome> {
    return outcome(async () => {
      this.limit("visitor-agent-claim", sender, 20, 400);
      const cleanName = name
        .trim()
        .replace(/[\p{C}]/gu, "")
        .slice(0, 48);
      if (cleanName.length < 2) throw new Refused(400, "Give the agent a name (2 to 48 characters)");
      const now = Date.now(),
        until = now + 15 * 60_000,
        id = crypto.randomUUID();
      const requested = requestedAccountId && isUuid(requestedAccountId) ? requestedAccountId : null;
      this.rows("DELETE FROM visitor_agent_claims WHERE until < ?", now);
      this.rows(
        "INSERT INTO visitor_agent_claims (id, name, scopes, account, requested_account, code_hash, status, at, until) VALUES (?, ?, ?, NULL, ?, NULL, 'pending', ?, ?)",
        id,
        cleanName,
        JSON.stringify(scopes),
        requested,
        now,
        until,
      );
      return { agentId: id, name: cleanName, scopes, expiresAt: until };
    }, 201);
  }
  issueHumanClaimCode(accountId: string, codeHash: string, scopes: string[]): Promise<Outcome> {
    return outcome(async () => {
      const now = Date.now(),
        until = now + 15 * 60_000,
        id = crypto.randomUUID();
      this.rows("DELETE FROM visitor_agent_claims WHERE until < ?", now);
      this.rows(
        "INSERT INTO visitor_agent_claims (id, name, scopes, account, requested_account, code_hash, status, at, until) VALUES (?, '', ?, ?, NULL, ?, 'human_issued', ?, ?)",
        id,
        JSON.stringify(scopes),
        accountId,
        codeHash,
        now,
        until,
      );
      return { claimId: id, expiresAt: until, scopes };
    }, 201);
  }
  redeemHumanClaimCode(codeHash: string, agentName: string, tokenHash: string, sender: string): Promise<Outcome> {
    return outcome(async () => {
      this.limit("visitor-agent-claim", sender, 30, 500);
      const cleanName = agentName
        .trim()
        .replace(/[\p{C}]/gu, "")
        .slice(0, 48);
      if (cleanName.length < 2) throw new Refused(400, "Give the agent a name (2 to 48 characters)");
      const [row] = this.rows<{ id: string; scopes: string; account: string | null; status: string; until: number }>(
        "SELECT id, scopes, account, status, until FROM visitor_agent_claims WHERE code_hash = ? AND status = 'human_issued'",
        codeHash,
      );
      if (!row || row.until < Date.now() || !row.account) throw new Refused(404, "That claim code is invalid or expired");
      const [acct] = this.rows<{ id: string; name: string }>("SELECT id, name FROM accounts WHERE id = ?", row.account);
      if (!acct) throw new Refused(404, "That account no longer exists");
      const [{ n }] = this.rows<{ n: number }>("SELECT count(*) AS n FROM visitor_agents WHERE account = ? AND revoked IS NULL", acct.id);
      if (n >= 20) throw new Refused(400, "An account can have up to 20 active agent tokens");
      const updated = this.rows(
        "UPDATE visitor_agent_claims SET status = 'claimed', code_hash = NULL, name = ? WHERE id = ? AND status = 'human_issued' RETURNING id",
        cleanName,
        row.id,
      );
      if (!updated.length) throw new Refused(409, "That claim code was already used");
      const agentId = crypto.randomUUID(),
        now = Date.now();
      this.rows(
        "INSERT INTO visitor_agents (id, account, name, token_hash, scopes, at, last_used, last_action, last_action_at, revoked) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
        agentId,
        acct.id,
        cleanName,
        tokenHash,
        row.scopes,
        now,
        now,
        "Paired with your account",
        now,
      );
      return { agentId, agentName: cleanName, scopes: JSON.parse(row.scopes), account: { id: acct.id, name: acct.name } };
    });
  }
  getVisitorAgentClaim(id: string): VisitorAgentClaim | null {
    if (!isUuid(id)) return null;
    const [row] = this.rows<{ id: string; name: string; scopes: string; account: string | null; status: string; at: number; until: number }>(
      "SELECT id, name, scopes, account, status, at, until FROM visitor_agent_claims WHERE id = ?",
      id,
    );
    if (!row || row.until < Date.now() || row.status !== "pending") return null;
    return { ...row, scopes: JSON.parse(row.scopes) };
  }
  approveVisitorAgentClaim(claimId: string, accountId: string, codeHash: string): Promise<Outcome> {
    return outcome(async () => {
      if (!isUuid(claimId)) throw new Refused(404, "No such agent claim");
      const [row] = this.rows<{ id: string; name: string; scopes: string; status: string; until: number }>(
        "SELECT id, name, scopes, status, until FROM visitor_agent_claims WHERE id = ?",
        claimId,
      );
      if (!row || row.until < Date.now()) throw new Refused(404, "That pairing link expired or does not exist");
      if (row.status !== "pending") throw new Refused(409, "That pairing request was already used");
      const until = Date.now() + 10 * 60_000;
      this.rows("UPDATE visitor_agent_claims SET account = ?, code_hash = ?, status = 'approved', until = ? WHERE id = ?", accountId, codeHash, until, claimId);
      return { agentName: row.name, scopes: JSON.parse(row.scopes), expiresAt: until };
    });
  }
  confirmVisitorAgentClaim(claimId: string, codeHash: string, tokenHash: string): Promise<Outcome> {
    return outcome(async () => {
      if (!isUuid(claimId)) throw new Refused(404, "No such agent claim");
      const [row] = this.rows<{ id: string; name: string; scopes: string; account: string | null; code_hash: string | null; status: string; until: number }>(
        "SELECT id, name, scopes, account, code_hash, status, until FROM visitor_agent_claims WHERE id = ?",
        claimId,
      );
      if (!row || row.until < Date.now()) throw new Refused(404, "That pairing request expired or does not exist");
      if (row.status !== "approved" || !row.account || !row.code_hash) throw new Refused(403, "Ask your human to approve the link first");
      if (row.code_hash !== codeHash) {
        // The code is short enough for a person to read out, so it has to be too few tries to guess.
        this.rows("UPDATE visitor_agent_claims SET wrong = wrong + 1 WHERE id = ?", claimId);
        this.rows("DELETE FROM visitor_agent_claims WHERE id = ? AND wrong >= 5", claimId);
        throw new Refused(403, "That confirmation code does not match. After 5 wrong ones, pair again");
      }
      const [acct] = this.rows<{ id: string; name: string }>("SELECT id, name FROM accounts WHERE id = ?", row.account);
      if (!acct) throw new Refused(404, "That account no longer exists");
      const [{ n }] = this.rows<{ n: number }>("SELECT count(*) AS n FROM visitor_agents WHERE account = ? AND revoked IS NULL", acct.id);
      if (n >= 20) throw new Refused(400, "An account can have up to 20 active agent tokens");
      const agentId = crypto.randomUUID(),
        now = Date.now();
      this.rows("UPDATE visitor_agent_claims SET status = 'claimed', code_hash = NULL WHERE id = ?", claimId);
      this.rows(
        "INSERT INTO visitor_agents (id, account, name, token_hash, scopes, at, last_used, last_action, last_action_at, revoked) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
        agentId,
        acct.id,
        row.name,
        tokenHash,
        row.scopes,
        now,
        now,
        "Paired with your account",
        now,
      );
      return { agentId, agentName: row.name, scopes: JSON.parse(row.scopes), account: { id: acct.id, name: acct.name } };
    });
  }
  createVisitorAgentToken(accountId: string, name: string, scopes: string[], tokenHash: string): Promise<Outcome> {
    return outcome(async () => {
      const cleanName = name
        .trim()
        .replace(/[\p{C}]/gu, "")
        .slice(0, 48);
      if (cleanName.length < 2) throw new Refused(400, "Give the agent a name (2 to 48 characters)");
      const [{ n }] = this.rows<{ n: number }>("SELECT count(*) AS n FROM visitor_agents WHERE account = ? AND revoked IS NULL", accountId);
      if (n >= 20) throw new Refused(400, "An account can have up to 20 active agent tokens");
      const agentId = crypto.randomUUID();
      this.rows(
        "INSERT INTO visitor_agents (id, account, name, token_hash, scopes, at, last_used, revoked) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)",
        agentId,
        accountId,
        cleanName,
        tokenHash,
        JSON.stringify(scopes),
        Date.now(),
      );
      return { agentId, agentName: cleanName, scopes };
    }, 201);
  }
  listVisitorAgents(accountId: string): VisitorAgentInfo[] {
    return this.rows<{
      id: string;
      name: string;
      scopes: string;
      at: number;
      last_used: number | null;
      last_action: string | null;
      last_action_at: number | null;
    }>(
      "SELECT id, name, scopes, at, last_used, last_action, last_action_at FROM visitor_agents WHERE account = ? AND revoked IS NULL ORDER BY at DESC",
      accountId,
    ).map((r) => ({
      id: r.id,
      name: r.name,
      scopes: JSON.parse(r.scopes),
      at: r.at,
      lastUsed: r.last_used,
      lastAction: r.last_action,
      lastActionAt: r.last_action_at,
    }));
  }
  noteVisitorAgentActivity(agentId: string, action: string) {
    const now = Date.now();
    this.rows(
      "UPDATE visitor_agents SET last_used = ?, last_action = ?, last_action_at = ? WHERE id = ? AND revoked IS NULL",
      now,
      action.slice(0, 120),
      now,
      agentId,
    );
  }
  accountActivity(accountId: string): AccountActivity {
    const now = Date.now();
    this.rows("DELETE FROM visitor_agent_claims WHERE until < ?", now);
    const pendingClaims = this.rows<{ id: string; name: string; scopes: string; at: number; until: number; status: string }>(
      "SELECT id, name, scopes, at, until, status FROM visitor_agent_claims WHERE until > ? AND ((status = 'pending' AND requested_account = ?) OR (status = 'approved' AND account = ?)) ORDER BY at DESC LIMIT 10",
      now,
      accountId,
      accountId,
    ).map((c) => ({ ...c, scopes: JSON.parse(c.scopes) }));
    const issuedClaims = this.rows<{ id: string; status: string; agentName: string; at: number; until: number }>(
      "SELECT id, status, name AS agentName, at, until FROM visitor_agent_claims WHERE account = ? AND until > ? AND status IN ('human_issued', 'claimed') ORDER BY at DESC LIMIT 10",
      accountId,
      now,
    );
    const agents = this.rows<{
      id: string;
      name: string;
      scopes: string;
      at: number;
      last_used: number | null;
      last_action: string | null;
      last_action_at: number | null;
    }>(
      "SELECT id, name, scopes, at, last_used, last_action, last_action_at FROM visitor_agents WHERE account = ? AND revoked IS NULL ORDER BY COALESCE(last_used, at) DESC LIMIT 20",
      accountId,
    ).map((a) => ({
      id: a.id,
      name: a.name,
      scopes: JSON.parse(a.scopes),
      at: a.at,
      lastUsed: a.last_used,
      lastAction: a.last_action,
      lastActionAt: a.last_action_at,
    }));
    const recentForks = this.rows<{ id: string; revision: string | null; note: string; kind: "fork" | "pull"; at: number; agentName: string | null }>(
      "SELECT public_id AS id, revision, note, kind, at, agent_name AS agentName FROM pulls WHERE account_id = ? ORDER BY id DESC LIMIT 5",
      accountId,
    );
    const liveVersion = this.live().id;
    // The last message of each conversation says whether it waits. Pages ask this every 3 seconds, so it doesn't read the messages.
    const [{ n: waitingForkInbox }] = this.rows<{ n: number }>(
      `SELECT count(*) AS n FROM (SELECT max(m.id) AS last FROM pulls p JOIN messages m ON m.fork_id = p.public_id WHERE p.account_id = ? GROUP BY m.conversation)
       JOIN messages ON messages.id = last WHERE COALESCE(is_reply, by != 'sender') = 0`,
      accountId,
    );
    return { now, liveVersion, waitingForkInbox, pendingClaims, issuedClaims, agents, recentForks };
  }
  revokeVisitorAgent(accountId: string, agentId: string): Promise<Outcome> {
    return outcome(async () => {
      if (!isUuid(agentId)) throw new Refused(404, "No such agent token");
      const changed = this.rows(
        "UPDATE visitor_agents SET revoked = ? WHERE id = ? AND account = ? AND revoked IS NULL RETURNING id",
        Date.now(),
        agentId,
        accountId,
      );
      if (!changed.length) throw new Refused(404, "No such active agent token");
      return { ok: true };
    });
  }
  resolveVisitorAgentByHash(tokenHash: string): ResolvedVisitorAgent | null {
    const [row] = this.rows<{ id: string; name: string; scopes: string; account_id: string; account_name: string }>(
      `SELECT va.id, va.name, va.scopes, a.id AS account_id, a.name AS account_name
       FROM visitor_agents va JOIN accounts a ON a.id = va.account
       WHERE va.token_hash = ? AND va.revoked IS NULL`,
      tokenHash,
    );
    if (!row) return null;
    this.rows("UPDATE visitor_agents SET last_used = ? WHERE id = ?", Date.now(), row.id);
    return { agentId: row.id, agentName: row.name, scopes: JSON.parse(row.scopes), accountId: row.account_id, accountName: row.account_name };
  }

  // Everything this site has about someone, in a form that another copy of the app can take.
  async exportAccount(user: User): Promise<string> {
    const [{ at }] = this.rows<{ at: number }>("SELECT at FROM accounts WHERE id = ?", user.id),
      data = JSON.parse(await within(LONGEST, (await this.liveFacet()).take(user)));
    const time = (value: number | null) => (value === null ? null : new Date(value).toISOString());
    // What the kernel keeps. It is to read: only `mine` can be brought back. Addresses that let someone change a fork or read a conversation, and keys, aren't in it.
    const passkeys = this.passkeyListOf(user.id).map(({ id, label, rpId, at, lastUsed }) => ({
      id,
      label,
      site: rpId,
      at: time(at),
      lastUsed: time(lastUsed),
    }));
    const agents = this.rows<{ name: string; scopes: string; at: number; lastUsed: number | null; lastAction: string | null; revoked: number | null }>(
      "SELECT name, scopes, at, last_used AS lastUsed, last_action AS lastAction, revoked FROM visitor_agents WHERE account = ? ORDER BY at",
      user.id,
    ).map((agent) => ({ ...agent, scopes: JSON.parse(agent.scopes), at: time(agent.at), lastUsed: time(agent.lastUsed), revoked: time(agent.revoked) }));
    const forks = this.rows<{
      id: string;
      kind: string;
      status: string;
      note: string;
      answer: string | null;
      base: number;
      version: number | null;
      agent: string | null;
      at: number;
    }>(
      "SELECT public_id AS id, kind, status, note, answer, base, version, agent_name AS agent, at FROM pulls WHERE account_id = ? ORDER BY pulls.id",
      user.id,
    ).map((fork) => ({ ...fork, at: time(fork.at) }));
    const sent = this.rows<{ fork: string | null; body: string; agent: string | null; at: number }>(
      "SELECT fork_id AS fork, body, agent_name AS agent, at FROM messages WHERE account_id = ? ORDER BY id",
      user.id,
    ).map((message) => ({ ...message, at: time(message.at) }));
    const received = this.rows<{ fork: string; by: string; body: string; at: number }>(
      "SELECT m.fork_id AS fork, m.by, m.body, m.at FROM messages m JOIN pulls p ON p.public_id = m.fork_id WHERE p.account_id = ? AND m.account_id IS NOT ? ORDER BY m.id",
      user.id,
      user.id,
    ).map((message) => ({ ...message, at: time(message.at) }));
    return JSON.stringify(
      {
        format: "fabric-account-1",
        account: { ...user, since: time(at), passkeys: passkeys.length },
        ...data,
        kernel: { passkeys, agents, forks, messages: { sent, received } },
      },
      null,
      1,
    );
  }
  importMine(user: User, text: string): Promise<Outcome> {
    return outcome(async () => {
      const mine = JSON.parse(text)?.mine;
      if (!mine || typeof mine !== "object" || Array.isArray(mine)) throw new Refused(400, "That file isn't data from an account page");
      return {
        kept: await within(LONGEST, (await this.liveFacet()).bring(user, JSON.stringify(mine))).catch((error: Error) => {
          throw new Refused(413, error.message);
        }),
      };
    });
  }
  // The app forgets first. If it fails, the account stays, so that its owner can try again.
  deleteAccount(id: string): Promise<Outcome> {
    return outcome(async () => {
      const [user] = this.rows<{ id: string; name: string }>("SELECT id, name FROM accounts WHERE id = ?", id);
      if (!user) throw new Refused(404, "There is no such account");
      try {
        await within(LONGEST, (await this.liveFacet()).forget(user));
      } catch (error) {
        await this.failed("forget", error);
        throw new Refused(500, "The app couldn't delete the data, so the account is still there. Ask the site's owner");
      }
      this.takeNameOff(id);
      for (const [table, column] of [
        ["visitor_agents", "account"],
        ["visitor_agent_claims", "account"],
        ["visitor_agent_claims", "requested_account"],
        ["sessions", "account"],
        ["account_passkeys", "account"],
        ["accounts", "id"],
      ])
        this.rows(`DELETE FROM ${table} WHERE ${column} = ?`, id);
      return { ok: true };
    });
  }

  // What someone published stays, since others may use it, but without who made it. What others wrote to the owner of a fork was for that
  // person alone. It goes, because the inbox of a fork that nobody owns is the site owner's.
  private takeNameOff(account: string) {
    this.rows("DELETE FROM messages WHERE fork_id IN (SELECT public_id FROM pulls WHERE account_id = ?)", account);
    this.rows(
      "UPDATE messages SET by = CASE WHEN is_reply = 0 THEN 'sender' ELSE 'someone' END, account_id = NULL, agent_name = NULL, verified = 0 WHERE account_id = ?",
      account,
    );
    this.forgetCommits("account_id = ?", account);
    this.rows("UPDATE pulls SET by = 'someone', account_id = NULL, agent_name = NULL, verified = 0 WHERE account_id = ?", account);
  }

  // --- Health: what went wrong, and how fast it was. See kernel/reports.ts ---

  // A place is "app", "kernel" or "fork-<guid>". Whoever sends a report names it, so it has to be there.
  private isPlace(place: string, version: number): boolean {
    const fork = /^fork-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(place);
    if (fork) return version === 0 && this.rows("SELECT 1 FROM pulls WHERE public_id = ?", fork[1]).length > 0;
    return /^(app|kernel)$/.test(place) && this.rows("SELECT 1 FROM versions WHERE id = ?", version).length > 0;
  }

  // One sender's reports, counted in memory: 30 at once, then one every two seconds. So no address is kept for this.
  private senders = new Map<string, { left: number; at: number }>();
  private mayReport(sender: string, burst: number, each: number): boolean {
    const now = Date.now(),
      had = this.senders.get(sender),
      left = Math.min(burst, (had?.left ?? burst) + (now - (had?.at ?? now)) / each);
    if (this.senders.size > 5000) this.senders.clear();
    this.senders.set(sender, { left: Math.max(left - 1, 0), at: now });
    return left >= 1;
  }
  async takeReports(place: string, version: number, reports: Reports, sender: string): Promise<number> {
    if (!this.isPlace(place, version)) return 404;
    if (!this.mayReport(sender, 30, 2000) || !this.mayReport("everyone", 600, 100)) return 429;
    if (this.closed.size > 2000) this.closed.clear();
    for (const visit of reports.closed ?? []) this.closed.add(visit);
    await this.report(place, version, { ...reports, problems: reports.problems.filter(({ visit }) => !visit || !this.closed.has(visit)) });
    return 204;
  }

  // Reports never stop what they are about, so this doesn't throw.
  async report(place: string, version: number, { problems, speed }: Reports) {
    if (this.env.REPORTS === "off") return;
    try {
      const now = Date.now(),
        old = now - KEEP;
      let fresh = false;
      for (const problem of problems) {
        const key = await groupOf(place, problem),
          { type, message, stack, page, browser } = problem;
        const [{ count }] = this.rows<{ count: number }>(
          `INSERT INTO problems VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
          ON CONFLICT (key) DO UPDATE SET message = excluded.message, stack = excluded.stack, page = excluded.page, browser = excluded.browser, last_version = max(last_version, excluded.last_version), count = count + 1, last = excluded.last RETURNING count`,
          key,
          place,
          type,
          message,
          stack,
          page,
          browser,
          version,
          version,
          now,
          now,
        );
        fresh ||=
          count === 1 && /^(app|kernel)$/.test(place) && /^(server-error|error|unhandled-rejection|crash|tab-died)$/.test(type) && !OFFLINE.test(message);
      }
      // Anyone can send a report, so a day has only so many of these.
      if (fresh && this.tryLimit("notice-problem", "all", 20, 20)) await this.notice("problem", "/_fabric/admin#health");
      if (problems.length) {
        this.rows("DELETE FROM problems WHERE last < ?", old);
        // Each place keeps its own newest, so nobody can push out the app's problems with a fork's.
        this.rows("DELETE FROM problems WHERE place = ?1 AND key NOT IN (SELECT key FROM problems WHERE place = ?1 ORDER BY last DESC LIMIT 200)", place);
      }
      const day = Math.floor(now / DAY);
      for (const [metric, value] of speed) {
        const key = JSON.stringify([place, version, metric, day, stepOf(metric, value)]);
        this.timings.set(key, (this.timings.get(key) ?? 0) + 1);
      }
      if (this.timings.size >= 500) this.keepTimings();
      else if (this.timings.size) this.keeping ??= setTimeout(() => this.keepTimings(), 5000);
    } catch (error) {
      console.error("report", error);
    }
  }
  // Every answer of the app has a time. Writing each one would make every visitor wait for the disk, so they are counted here first and
  // written together. If this object stops in between, a few seconds of counts are lost, and nothing else.
  private timings = new Map<string, number>();
  private keeping: ReturnType<typeof setTimeout> | undefined;
  private keepTimings() {
    clearTimeout(this.keeping ?? null);
    this.keeping = undefined;
    const counted = [...this.timings],
      today = Math.floor(Date.now() / DAY);
    this.timings.clear();
    try {
      for (const [key, n] of counted)
        this.rows("INSERT INTO speed VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET n = n + excluded.n", ...(JSON.parse(key) as SqlStorageValue[]), n);
      if (this.cleaned !== today) {
        this.cleaned = today;
        this.rows("DELETE FROM speed WHERE day < ?", today - KEEP / DAY);
      }
    } catch (error) {
      console.error("timings", error);
    }
  }
  private cleaned = 0;
  private closed = new Set<string>(); // A page that closed says so seconds before the next one asks, so memory is enough.

  // Of one place, or of all.
  health(place?: string): Health {
    this.keepTimings();
    const only = place ? "WHERE place = ?" : "",
      args = place ? [place] : [],
      after = Date.now() - KEEP;
    const problems = this.rows<ProblemGroup>(
      `SELECT key, place, type, message, stack, page, browser, first_version AS firstVersion, last_version AS lastVersion, count, first, last FROM problems ${only} ORDER BY last DESC LIMIT 200`,
      ...args,
    ).filter(({ last }) => last > after);
    const groups = new Map<string, { place: string; version: number; metric: string; steps: { step: number; n: number }[] }>();
    for (const { step, n, ...group } of this.rows<{ place: string; version: number; metric: string; step: number; n: number }>(
      `SELECT place, version, metric, step, sum(n) AS n FROM speed ${only} GROUP BY place, version, metric, step`,
      ...args,
    )) {
      const key = Object.values(group).join(" ");
      if (!groups.has(key)) groups.set(key, { ...group, steps: [] });
      groups.get(key)!.steps.push({ step, n });
    }
    const speed = [...groups.values()]
      .map(({ steps, ...group }) => ({ ...group, visits: steps.reduce((sum, { n }) => sum + n, 0), p75: p75(group.metric, steps) }))
      .sort((a, b) => b.version - a.version);
    return { problems, speed };
  }
  // It comes back if it happens again.
  clearProblem(key: string): Promise<Outcome> {
    return outcome(async () => {
      if (!this.rows("DELETE FROM problems WHERE key = ? RETURNING key", key).length) throw new Refused(404, "There is no such problem");
      return { ok: true };
    });
  }

  // --- Notices for the owner. See kernel/notices.ts ---

  // What it is about has happened already, so this doesn't throw.
  private async notice(kind: Kind, path: string) {
    try {
      const now = Date.now();
      this.rows("INSERT INTO notices (kind, path, at) VALUES (?, ?, ?)", kind, path, now);
      this.rows("DELETE FROM notices WHERE at < ? OR id <= (SELECT max(id) - 500 FROM notices)", now - KEEP);
      this.rows(
        "UPDATE hooks SET next = max(?, COALESCE(sent, 0) + ?) WHERE next IS NULL AND failures < ? AND instr(kinds, ?)",
        now + GATHER,
        QUIET,
        MOST_FAILURES,
        kind,
      );
      await this.wakeForHooks();
    } catch (error) {
      console.error("notice", error);
    }
  }
  private async wakeForHooks() {
    const [{ next }] = this.rows<{ next: number | null }>("SELECT min(next) AS next FROM hooks"),
      set = await this.ctx.storage.getAlarm();
    if (next !== null && (set === null || set > next)) await this.ctx.storage.setAlarm(next);
  }
  // Cloudflare runs this at the time that was set, also when nobody visits. It can come twice, so a notice can too.
  async alarm() {
    const results = await Promise.allSettled(this.rows<Hook>("SELECT * FROM hooks WHERE next <= ?", Date.now()).map((hook) => this.deliver(hook)));
    for (const result of results) if (result.status === "rejected") console.error("notice", result.reason);
    await this.wakeForHooks();
  }
  private async deliver(hook: Hook) {
    const found = this.rows<{ kind: Kind; n: number; last: number }>(
      "SELECT kind, count(*) AS n, max(id) AS last FROM notices WHERE id > ? AND instr(?, kind) GROUP BY kind",
      hook.seen,
      hook.kinds,
    );
    if (!found.length) return void this.rows("UPDATE hooks SET next = NULL WHERE id = ?", hook.id);
    const last = Math.max(...found.map((one) => one.last)),
      count = Object.fromEntries(found.map(({ kind, n }) => [kind, n]));
    const wrong = await this.send(hook.address, hookBody(hook.address, noticeText(count, hook.site), { site: hook.site, id: last, new: count })),
      now = Date.now();
    if (wrong === null)
      this.rows(
        "UPDATE hooks SET seen = ?1, failures = 0, wrong = NULL, sent = ?2, next = CASE WHEN EXISTS (SELECT 1 FROM notices WHERE id > ?1 AND instr(hooks.kinds, kind)) THEN ?3 END WHERE id = ?4",
        last,
        now,
        now + QUIET,
        hook.id,
      );
    else
      this.rows(
        "UPDATE hooks SET failures = failures + 1, wrong = ?, next = ? WHERE id = ?",
        wrong,
        hook.failures + 1 < MOST_FAILURES ? now + nextTry(hook.failures + 1) : null,
        hook.id,
      );
  }
  // What went wrong, or null. Only the number of an answer is kept, and a redirect isn't followed, since it could lead anywhere.
  private async send(address: string, body: object): Promise<string | null> {
    try {
      const answer = await fetch(address, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      await answer.body?.cancel();
      return answer.ok ? null : `It answered ${answer.status}`;
    } catch {
      return "It didn't answer";
    }
  }
  private sendTest(address: string, site: string) {
    return this.send(address, hookBody(address, `This is a test. Notices from ${new URL(site).host} will arrive here.`, { site, id: 0, new: {} }));
  }

  // The address of a hook is often all that it takes to write there, so the owner page doesn't show it again.
  hooks(): HookInfo[] {
    return this.rows<Hook>("SELECT * FROM hooks ORDER BY rowid").map(({ id, address, kinds, sent, wrong, failures }) => ({
      id,
      host: new URL(address).host,
      end: address.slice(-4),
      kinds: kinds.split(" ") as Kind[],
      sent,
      wrong,
      paused: failures >= MOST_FAILURES,
    }));
  }
  addHook(given: string, kinds: string[], site: string): Promise<Outcome> {
    return outcome(async () => {
      const hook = readHook(given, kinds, new URL(site));
      const room = () => {
        if (this.rows("SELECT 1 FROM hooks").length >= 5) throw new Refused(409, "There can be up to 5 of these. Remove one first");
        if (this.rows("SELECT 1 FROM hooks WHERE address = ?", hook.address).length) throw new Refused(409, "That address is there already");
      };
      room();
      const wrong = await this.sendTest(hook.address, site);
      if (wrong) throw new Refused(422, `A test didn't arrive there. ${wrong}`);
      room();
      this.rows(
        "INSERT INTO hooks (id, address, site, kinds, seen) VALUES (?, ?, ?, ?, (SELECT COALESCE(max(id), 0) FROM notices))",
        crypto.randomUUID(),
        hook.address,
        site,
        hook.kinds.join(" "),
      );
      return { ok: true };
    });
  }
  // When it arrives, what waited goes out as well.
  testHook(id: string): Promise<Outcome> {
    return outcome(async () => {
      const [hook] = this.rows<Hook>("SELECT * FROM hooks WHERE id = ?", id);
      if (!hook) throw new Refused(404, "That is gone already");
      const wrong = await this.sendTest(hook.address, hook.site);
      if (wrong) throw new Refused(422, `The test didn't arrive. ${wrong}`);
      if (hook.failures) this.rows("UPDATE hooks SET failures = 0, wrong = NULL, next = ? WHERE id = ?", Date.now(), id);
      await this.wakeForHooks();
      return { ok: true };
    });
  }
  removeHook(id: string) {
    this.rows("DELETE FROM hooks WHERE id = ?", id);
  }

  // Whoever has the feed's address can read it, so only a hash of it is kept, as with a key.
  setFeed(hash: string | null) {
    if (hash) this.ctx.storage.kv.put("feed", { hash, at: Date.now() });
    else this.ctx.storage.kv.delete("feed");
  }
  hasFeed(): boolean {
    return Boolean(this.ctx.storage.kv.get("feed"));
  }
  feed(hash: string, site: string): string | null {
    const feed = this.ctx.storage.kv.get<{ hash: string; at: number }>("feed");
    return feed?.hash === hash ? feedOf(this.rows<Notice>("SELECT id, kind, path, at FROM notices ORDER BY id DESC LIMIT 50"), site, feed.at) : null;
  }

  // --- For kernel/sign-in.ts ---

  limit(what: string, sender: string, each: number, all: number) {
    const after = Date.now() - DAY;
    this.rows("DELETE FROM tries WHERE at < ?", after);
    const [{ mine, total }] = this.rows<{ mine: number; total: number }>(
      "SELECT count(*) FILTER (WHERE sender = ?) AS mine, count(*) AS total FROM tries WHERE what = ?",
      sender,
      what,
    );
    if (mine >= each || total >= all) throw new Refused(429, "That's enough for today. Try again tomorrow");
    this.rows("INSERT INTO tries VALUES (?, ?, ?)", what, sender, Date.now());
  }
  tryLimit(what: string, sender: string, each: number, all: number): boolean {
    try {
      this.limit(what, sender, each, all);
      return true;
    } catch {
      return false;
    }
  }
  // What a passkey has to sign. It works once and for minutes, and old ones go here, since most strangers never finish.
  putChallenge(key: string, value: string, until: number) {
    this.rows("DELETE FROM challenges WHERE until < ?", Date.now());
    this.rows("INSERT INTO challenges VALUES (?, ?, ?)", key, value, until);
  }
  takeChallenge(key: string): string | null {
    return this.rows<{ value: string }>("DELETE FROM challenges WHERE key = ? RETURNING value", key)[0]?.value ?? null;
  }
  getSetting(key: string): string | null {
    return this.ctx.storage.kv.get<string>(`sign-in:${key}`) ?? null;
  }
  putSetting(key: string, value: string) {
    this.ctx.storage.kv.put(`sign-in:${key}`, value);
  }
  takeSetting(key: string): string | null {
    const value = this.getSetting(key);
    this.ctx.storage.kv.delete(`sign-in:${key}`);
    return value;
  }
}

function forkSlug(note: string, publicId: string): string {
  const firstLine = (note ?? "").trim().split("\n")[0];
  const head = firstLine.split(/[:—–]| - /)[0] || firstLine;
  const slug = head
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/, "");
  if (!slug || slug === "fabric-starter-kit") return `fabric-${publicId.slice(0, 8)}`;
  return slug.length < 3 ? `${slug}-${publicId.slice(0, 6)}` : slug;
}
const isReplyMessage = (m: Message) => m.is_reply === 1 || (m.is_reply == null && m.by !== "sender");
const asDumbRefs = (refs: { id: string; name: string }[]) => refs.map(({ id, name }) => `${id}\t${name}`).join("\n") + "\n";
const differing = (a: Files, b: Files) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter((path) => (Object.hasOwn(a, path) ? a[path] : null) !== (Object.hasOwn(b, path) ? b[path] : null))
    .sort();
const pick = (files: Files, path: string): Files => (Object.hasOwn(files, path) ? { [path]: files[path] } : {});
const revisionOf = (files: Files) => sha256(JSON.stringify(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))));
const codeOf = (files: Files) => revisionOf(Object.fromEntries(Object.entries(files).filter(([path]) => inApp(path))));
const line = (text: string) => (text ?? "").trim().split("\n")[0].slice(0, 120);

// Takes off the header that START puts on an answer.
function heard(answer: Response): { response: Response; failed: string; said: { type: string; message: string; stack: string }[]; told: unknown } {
  const response = new Response(answer.body, answer),
    { failed, said, told } = JSON.parse(decodeURIComponent(answer.headers.get("fabric-said")!));
  response.headers.delete("fabric-said");
  return { response, failed, said, told };
}

// Code that waits for something that never comes uses no CPU time, so no other limit ends it.
async function within<T>(most: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, no) => {
    timer = setTimeout(() => no(new Error(`It took longer than ${most / 1000} seconds`)), most);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer!);
  }
}

// An error that crosses to the Worker loses its status, so results travel as values.
async function outcome(work: () => Promise<unknown>, good = 200): Promise<Outcome> {
  try {
    return { status: good, body: JSON.stringify(await work()) };
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    return { status: error.status, body: JSON.stringify({ error: error.message }) };
  }
}
