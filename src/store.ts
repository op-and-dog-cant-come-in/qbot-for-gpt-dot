import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { homedir } from "node:os";
import type { InboundMessage } from "@tencent-connect/qqbot-nodejs";

export class Failure extends Error {}
export function check(
  value: unknown,
  code = "INVALID_ARGUMENT",
): asserts value {
  if (!value) throw new Failure(code);
}
export const hash = (...parts: string[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");
export const home = resolve(
  process.env.QBOT_HOME || resolve(homedir(), ".qbot"),
);
export const dataDir = resolve(
  home,
  existsSync(resolve(home, ".qbot")) ? ".qbot" : "data",
);
export function openStore(app: string, memory = false) {
  check(app, "APP_ID_REQUIRED");
  const dir = dataDir;
  if (!memory) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(
    memory ? ":memory:" : resolve(dir, hash(app) + ".sqlite"),
  );
  db.exec(`PRAGMA busy_timeout=5000;
 PRAGMA journal_mode=WAL;
 CREATE TABLE IF NOT EXISTS messages(
 eventId TEXT PRIMARY KEY,conversation TEXT NOT NULL,peer TEXT NOT NULL,msgId TEXT NOT NULL,
 sender TEXT NOT NULL,kind TEXT NOT NULL,receivedAt TEXT NOT NULL,payload TEXT NOT NULL,
 state TEXT NOT NULL,mail TEXT NOT NULL,tries INTEGER DEFAULT 0,nextTry INTEGER DEFAULT 0,
 UNIQUE(conversation,msgId));
 CREATE INDEX IF NOT EXISTS history ON messages(conversation,receivedAt);
 CREATE INDEX IF NOT EXISTS outbox ON messages(mail,nextTry);
 CREATE TABLE IF NOT EXISTS notification_settings(
 id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT CHECK(mode IN ('off','mail','winapp')),
 lastError TEXT, lastSubmitted TEXT);
 INSERT OR IGNORE INTO notification_settings(id) VALUES(1);
 CREATE TABLE IF NOT EXISTS notification_timing(
 id INTEGER PRIMARY KEY CHECK(id=1),mode TEXT,finishedAt TEXT,batchSize INTEGER,
 queueMs INTEGER,prepareMs INTEGER,submitMs INTEGER,confirmMs INTEGER,totalMs INTEGER);
 CREATE TABLE IF NOT EXISTS contacts(
 alias TEXT PRIMARY KEY, conversation TEXT UNIQUE NOT NULL, number TEXT NOT NULL,
 scope TEXT NOT NULL, canSend INTEGER NOT NULL DEFAULT 0, UNIQUE(scope,number));
 CREATE TABLE IF NOT EXISTS imported_groups(
 conversation TEXT PRIMARY KEY REFERENCES contacts(conversation) ON DELETE CASCADE,
 peer TEXT UNIQUE NOT NULL);
 CREATE TABLE IF NOT EXISTS sent(requestId TEXT PRIMARY KEY,digest TEXT,status TEXT,messageId TEXT);
 CREATE TABLE IF NOT EXISTS worker(id INTEGER PRIMARY KEY,owner TEXT,beat INTEGER,connection TEXT,stop INTEGER,fault TEXT);`);
  return db;
}
export type DB = DatabaseSync;
export function needsNotification(m: InboundMessage) {
  return m.kind === "c2c" || mentioned(m);
}
export function receive(db: DB, app: string, m: InboundMessage) {
  const group = m.kind === "group";
  check(group || m.kind === "c2c", "UNSUPPORTED_SCOPE");
  const peer = group ? m.groupOpenid : m.author.id;
  check(peer && m.messageId, "BAD_EVENT");
  const conversation =
    (group ? "group_" : "user_") + hash(app, m.kind, peer).slice(0, 24);
  const sender = "member_" + hash(conversation, m.author.id).slice(0, 24);
  const wake = needsNotification(m);
  const eventId = "evt_" + randomUUID();
  // The message and its pending delivery are one atomic SQLite write.
  const result = db
    .prepare(
      `INSERT INTO messages(eventId,conversation,peer,msgId,sender,kind,receivedAt,payload,state,mail)
 VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(conversation,msgId) DO NOTHING`,
    )
    .run(
      eventId,
      conversation,
      peer,
      m.messageId,
      sender,
      m.rawEventType,
      new Date().toISOString(),
      JSON.stringify(m),
      wake ? "pending" : "stored",
      wake ? "queued" : "none",
    );
  return result.changes ? eventId : null;
}
export function event(db: DB, id: string) {
  const row = db
    .prepare("SELECT rowid,* FROM messages WHERE eventId=?")
    .get(id);
  check(row, "EVENT_NOT_FOUND");
  return row;
}
export function history(
  db: DB,
  conversation: string,
  limit: number,
  before?: ReturnType<typeof event>,
) {
  check(!before || before.conversation === conversation, "TARGET_MISMATCH");
  return db
    .prepare(
      "SELECT * FROM messages WHERE conversation=? AND rowid<? ORDER BY rowid DESC LIMIT ?",
    )
    .all(conversation, before?.rowid ?? Number.MAX_SAFE_INTEGER, limit)
    .map(view);
}
export function ack(db: DB, id: string, state: "handled" | "ignored") {
  return db
    .prepare(
      "UPDATE messages SET state=?,mail=CASE WHEN mail='queued' THEN 'cancelled' ELSE mail END WHERE eventId=? AND state='pending'",
    )
    .run(state, id).changes;
}
export function view(row: ReturnType<typeof event>) {
  const m: InboundMessage = JSON.parse(String(row.payload));
  const { eventId, conversation, sender, kind, receivedAt, state, mail } = row;
  return {
    eventId,
    conversation,
    sender,
    name: m.author.name,
    kind,
    receivedAt,
    timestamp: m.timestamp,
    state,
    mail,
    notification: mail,
    mentionedBot: mentioned(m),
    content: m.content.replace(/<@!?[\w-]+>/g, (tag) => {
      const id = tag.replace(/[<@!>]/g, "");
      return m.mentions?.some(
        (x) => x.is_you && (x.id === id || x.member_openid === id),
      )
        ? "@bot"
        : "@member";
    }),
    attachments:
      m.attachments?.map((a, index) => ({
        index,
        type: a.content_type,
        size: a.size,
        name: a.filename,
      })) ?? [],
  };
}
function mentioned(m: InboundMessage) {
  return (
    m.rawEventType === "GROUP_AT_MESSAGE_CREATE" ||
    m.mentions?.some((x) => x.is_you === true) === true
  );
}
type Binding = { number: string; conversation: string };
export function bindings(
  path = resolve(home, "allowlist.json"),
): Map<string, Binding> {
  const list = new Map<string, Binding>();
  if (!existsSync(path)) return list;
  const bad = "INVALID_ALLOWLIST";
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    throw new Failure(bad);
  }
  check(raw && typeof raw === "object" && !Array.isArray(raw), bad);
  for (const [alias, b] of Object.entries(raw as Record<string, Binding>)) {
    check(
      /^[a-zA-Z][\w-]{0,63}$/.test(alias) &&
        typeof b?.number === "string" &&
        /^\d+$/.test(b.number) &&
        typeof b.conversation === "string" &&
        /^(group|user)_[a-f0-9]{24}$/.test(b.conversation),
      bad,
    );
    list.set(alias, b);
  }
  return list;
}
export function worker(db: DB) {
  const row = db.prepare("SELECT * FROM worker WHERE id=1").get();
  return {
    active:
      !!row &&
      Number(row.beat) > Date.now() - 15000 &&
      row.connection !== "stopped",
    row,
  };
}
