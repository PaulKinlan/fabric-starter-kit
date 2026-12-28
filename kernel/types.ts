// What the kernel's files pass to each other. Only types, so nothing here runs, and no file has to load the store to talk about it.
import type { Kernel } from "./store.ts";

export interface Env {
  KERNEL: DurableObjectNamespace<Kernel>;
  LOADER: WorkerLoader;
  APP_SANDBOX?: string;
  AGENTS_MAY_PUBLISH?: string;
  REQUIRE_ACCOUNT_TO_PUBLISH?: string;
  SETUP_CODE?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  PASSKEY_HOME?: string;
  ADDRESSES?: string;
  REPORTS?: string;
}

export interface User {
  id: string;
  name: string;
}
export interface AccountPasskey {
  id: string;
  account: string;
  publicKey: string;
  counter: number;
  rpId: string;
}
export interface AccountPasskeyInfo {
  id: string;
  label: string;
  rpId: string;
  at: number | null;
  lastUsed: number | null;
}

export interface Actor {
  accountId: string;
  accountName: string;
  agentName?: string | null;
}
export interface Version {
  id: number;
  note: string;
  by: string;
  at: number;
  commit_id: string;
}
export interface Pull {
  id: string;
  kind: "pull" | "fork";
  base: number;
  note: string;
  status: "open" | "merged" | "accepted" | "closed";
  answer: string | null;
  version: number | null;
  by: string;
  at: number;
  words: boolean;
  revision: string | null;
  running: boolean;
  deployOnly: string[];
  accountId: string | null;
  agentName: string | null;
  verified: boolean;
}
export interface Message {
  by: string;
  body: string;
  at: number;
  account_id?: string | null;
  agent_name?: string | null;
  verified?: number;
  fork_id?: string | null;
  is_reply?: number | null;
}
export interface ForkInboxThread {
  conversation: string;
  forkId: string;
  forkNote: string;
  waiting: boolean;
  messages: Message[];
}
export interface VisitorAgentClaim {
  id: string;
  name: string;
  scopes: string[];
  account: string | null;
  requestedAccount?: string | null;
  status: string;
  at: number;
  until: number;
}
export interface VisitorAgentInfo {
  id: string;
  name: string;
  scopes: string[];
  at: number;
  lastUsed: number | null;
  lastAction?: string | null;
  lastActionAt?: number | null;
}
export interface AccountActivity {
  now: number;
  liveVersion: number;
  waitingForkInbox: number;
  pendingClaims: { id: string; name: string; scopes: string[]; at: number; until: number; status: string }[];
  issuedClaims: { id: string; status: string; agentName: string; at: number; until: number }[];
  agents: { id: string; name: string; scopes: string[]; at: number; lastUsed: number | null; lastAction: string | null; lastActionAt: number | null }[];
  recentForks: { id: string; revision: string | null; note: string; kind: "fork" | "pull"; at: number; agentName: string | null }[];
}
export interface ResolvedVisitorAgent {
  agentId: string;
  agentName: string;
  scopes: string[];
  accountId: string;
  accountName: string;
}
export interface VersionDetail extends Version {
  diff: Record<string, string>;
  app: Record<string, string>;
}
export interface Outcome {
  status: number;
  body: string;
}
// A pull request as the owner page shows it. `cut` names the files whose changes were too long for that page.
export interface Review extends Pull {
  diff: Record<string, string>;
  cut: string[];
}
// The first owner, with a copy of their passkeys. Keys of the owner's agents are shown once, and only their hashes are kept.
export interface OwnerRecord {
  name: string;
  userId: string;
  passkeys: (Omit<AccountPasskey, "account" | "rpId"> & { label?: string; rpId?: string; at?: number | null; lastUsed?: number | null })[];
}
export interface AgentKey {
  id: string;
  name: string;
  hash: string;
  at: number;
}
export type Who = { role: "owner" | "agent"; name: string; userId?: string };
