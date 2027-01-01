#!/usr/bin/env node
import { parseArgs } from "node:util";
import { existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import {
  home,
  dataDir,
  openStore,
  worker,
  event,
  history,
  ack,
  view,
  Failure,
  check,
} from "./store.ts";
import { start, run, restart } from "./daemon.ts";
import {
  contacts,
  forConversation,
  lookup,
  manage,
  summary,
  permitted,
} from "./contacts.ts";
import { replyKey, send } from "./send.ts";
import { gmail, mailStatus } from "./mail.ts";
import { notification, selectMode } from "./notify.ts";
import { dot } from "./winapp.ts";
import { dotReader, powerShellPath } from "./dot-reader.ts";
import { download, inspectImages } from "./attachment.ts";
import pkg from "../package.json" with { type: "json" };

const help = [
  "init | config path | doctor",
  "start | stop | restart | status | version | help",
  "mail verify",
  "notify use winapp|mail|off",
  "notify check winapp",
  "targets",
  "contact list",
  "contact bind --target ALIAS --kind group|user --number NUMBER --event-id ID",
  "contact allow|deny|unbind --target ALIAS",
  "inbox [--target ALIAS] [--limit N]",
  "get --event-id ID",
  "inspect --event-id ID [--context N] [--no-images]",
  "respond --event-id ID --stdin [--type text|markdown|card] [--dry-run]",
  "attachment download --event-id ID --index N",
  "history (--conversation REF | --target ALIAS) [--before ID] [--limit N]",
  "ack --event-id ID --state handled|ignored",
  "send --target ALIAS --request-id KEY --stdin [--type text|markdown|card] [--dry-run]",
  "reply --target ALIAS --event-id ID --request-id KEY --stdin [--type text|markdown|card] [--dry-run]",
  "send status --request-id KEY",
];
function args() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        help: { type: "boolean" },
        version: { type: "boolean" },
        json: { type: "boolean" },
        stdin: { type: "boolean" },
        "dry-run": { type: "boolean" },
        "no-images": { type: "boolean" },
        ...Object.fromEntries(
          [
            "limit",
            "context",
            "index",
            "event-id",
            "conversation",
            "target",
            "request-id",
            "state",
            "before",
            "kind",
            "number",
            "type",
          ].map((k) => [k, { type: "string" }]),
        ),
      } as Record<string, { type: "string" | "boolean" }>,
    });
  } catch {
    throw new Failure("INVALID_ARGUMENT");
  }
}
async function main() {
  const { values: v, positionals: pos } = args();
  const command = pos.join(" ");
  check(command === "inspect" || (v.context === undefined && !v["no-images"]));
  if (v.help || (!command && !v.version) || command === "help")
    return { commands: [...help, "conversations [--limit N]"] };
  if (v.version || command === "version") return { version: pkg.version };
  const env = resolve(home, ".env");
  const paths = {
    home,
    env,
    data: dataDir,
    profiles: resolve(home, "profiles"),
    skill: fileURLToPath(new URL("../skills/qbot/SKILL.md", import.meta.url)),
  };
  if (command === "config path") return paths;
  if (command === "init") {
    check(Object.keys(v).every((k) => k === "json"));
    for (const dir of [home, dataDir, resolve(paths.profiles, "friends")])
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    const created = [];
    for (const [file, body] of [
      [env, "appId=\nappSecret=\nSMTP_USER=\nSMTP_PASS=\nDOT_EMAIL=\n"],
      [resolve(paths.profiles, "persona.md"), "# 角色设定\n"],
      [resolve(paths.profiles, "friends.md"), "# 好友画像\n"],
    ]) {
      if (!existsSync(file)) {
        writeFileSync(file, body, { flag: "wx", mode: 0o600 });
        created.push(file);
      }
    }
    return { ...paths, created };
  }
  if (existsSync(env)) process.loadEnvFile(env);
  if (command === "doctor") {
    return {
      version: pkg.version,
      node: process.version,
      platform: process.platform,
      home,
      envFile: existsSync(env),
      credentialsPresent: !!(process.env.appId && process.env.appSecret),
      powerShellInstalled: existsSync(powerShellPath()),
      mail: mailStatus(),
      skill: existsSync(paths.skill),
    };
  }
  if (command === "notify check winapp") {
    const reader = dotReader();
    try {
      return await dot(reader);
    } finally {
      reader.close();
    }
  }
  if (command === "mail verify") {
    const mail = gmail();
    check(mail, "MAIL_NOT_CONFIGURED");
    return mail.verify();
  }
  const app = process.env.appId;
  check(app, "APP_ID_REQUIRED");
  const db = openStore(app);
  const req = (key: string) => {
    const value = v[key];
    check(typeof value === "string" && value);
    return value;
  };
  const id = () => req("event-id");
  const limit = Number(v.limit ?? 10);
  check(Number.isInteger(limit) && limit > 0 && limit <= 50);
  const { active, row } = worker(db);
  if (pos[0] === "notify" && pos[1] === "use") {
    check(pos.length === 3 && Object.keys(v).every((k) => k === "json"));
    return selectMode(db, pos[2]);
  }
  if (pos[0] === "_worker" || command === "start" || command === "restart") {
    check(process.env.appSecret, "CREDENTIALS_REQUIRED");
    if (command === "restart") return restart(db);
    if (command === "start") return start(db);
    check(pos[1]);
    await run(db, app, process.env.appSecret, pos[1]);
    return { stopped: true };
  }
  switch (command) {
    case "attachment download": {
      check(
        Object.keys(v).every((k) => ["event-id", "index", "json"].includes(k)),
      );
      const index = req("index");
      check(/^(0|[1-9]\d{0,5})$/.test(index));
      return download(db, id(), Number(index));
    }
    case "stop":
      if (active)
        db.prepare("UPDATE worker SET stop=1 WHERE owner=?").run(row!.owner);
      return { stopRequested: active };
    case "status":
      return {
        active,
        connection: active ? row!.connection : "stopped",
        fault: row?.fault ?? null,
        mailConfigured: mailStatus() === "configured",
        mailConfig: mailStatus(),
        notification: notification(db),
        ...db
          .prepare(
            "SELECT count(*) messages,count(*) FILTER(WHERE state='pending') pending,count(*) FILTER(WHERE mail='queued') queued,count(*) FILTER(WHERE mail='failed') failed,count(*) FILTER(WHERE mail='unknown') unknown FROM messages",
          )
          .get(),
      };
    case "contact list":
      return [...contacts(db).values()].map(summary);
    case "contact bind":
    case "contact allow":
    case "contact deny":
    case "contact unbind": {
      const bind = pos[1] === "bind";
      check(
        Object.keys(v).every((k) =>
          [
            "target",
            "json",
            ...(bind ? ["kind", "number", "event-id"] : []),
          ].includes(k),
        ),
      );
      return manage(
        db,
        pos[1],
        req("target"),
        bind
          ? { eventId: id(), number: req("number"), kind: req("kind") }
          : undefined,
      );
    }
    case "targets":
      return [...permitted(db).values()].map(summary);
    case "conversations":
      return db
        .prepare(
          "SELECT conversation,count(*) messages,max(receivedAt) lastReceived FROM messages GROUP BY conversation ORDER BY max(rowid) DESC LIMIT ?",
        )
        .all(limit);
    case "inbox": {
      const filter =
        v.target === undefined ? null : lookup(db, req("target")).conversation;
      return db
        .prepare(
          "SELECT * FROM messages WHERE state='pending' AND (? IS NULL OR conversation=?) ORDER BY rowid LIMIT ?",
        )
        .all(filter, filter, limit)
        .map(view);
    }
    case "get":
      return view(event(db, id()));
    case "inspect": {
      check(
        Object.keys(v).every((k) =>
          ["event-id", "context", "no-images", "json"].includes(k),
        ),
      );
      const count = v.context ?? "0";
      check(
        typeof count === "string" &&
          /^(0|[1-9]\d?)$/.test(count) &&
          Number(count) <= 50,
      );
      const source = event(db, id());
      const message = view(source);
      const conversation = String(message.conversation);
      const contact = forConversation(db, conversation);
      const requestId = replyKey(id());
      const sendStatus =
        db.prepare("SELECT status FROM sent WHERE requestId=?").get(requestId)
          ?.status ?? null;
      if (
        contact?.canSend &&
        message.state === "pending" &&
        !sendStatus &&
        !v["no-images"] &&
        message.attachments.length
      )
        message.attachments = await inspectImages(source, message.attachments);
      return {
        active,
        connection: active ? row!.connection : "stopped",
        message,
        target: contact?.alias ?? null,
        canSend: contact?.canSend ?? false,
        requestId,
        sendStatus,
        context:
          contact?.canSend && Number(count)
            ? history(db, conversation, Number(count), source)
            : [],
      };
    }
    case "history": {
      check((v.target === undefined) !== (v.conversation === undefined));
      const conversation =
        v.target === undefined
          ? req("conversation")
          : lookup(db, req("target")).conversation;
      return history(
        db,
        conversation,
        limit,
        v.before ? event(db, req("before")) : undefined,
      );
    }
    case "ack": {
      const state = req("state");
      check(state === "handled" || state === "ignored");
      check(ack(db, id(), state), "NOT_PENDING");
      return { eventId: id(), state };
    }
    case "send status": {
      const result = db
        .prepare(
          "SELECT requestId,status,messageId FROM sent WHERE requestId=?",
        )
        .get(req("request-id"));
      check(result, "REQUEST_NOT_FOUND");
      return result;
    }
    case "respond":
    case "send":
    case "reply": {
      const autoAck = command === "respond";
      check(
        Object.keys(v).every((k) =>
          [
            ...(autoAck ? [] : ["target", "request-id"]),
            "json",
            "type",
            "stdin",
            "dry-run",
            "event-id",
          ].includes(k),
        ),
      );
      check(
        v.stdin &&
          !process.stdin.isTTY &&
          (command !== "send" || v["event-id"] === undefined),
      );
      const eventId = command === "send" ? undefined : id();
      const target = autoAck
        ? forConversation(db, String(event(db, id()).conversation))?.alias
        : req("target");
      check(target, "SEND_DENIED");
      const requestId = autoAck ? replyKey(id()) : req("request-id");
      const result = await send(db, {
        autoAck,
        target,
        type: v.type === undefined ? "text" : req("type"),
        eventId,
        requestId,
        dry: !!v["dry-run"],
        text: readFileSync(0, "utf8")
          .replace(/^\uFEFF/, "")
          .replace(/\r?\n$/, ""),
      });
      return autoAck
        ? {
            ...result,
            target,
            eventId,
            requestId,
            state: event(db, id()).state,
          }
        : result;
    }
    default:
      throw new Failure("INVALID_ARGUMENT");
  }
}
try {
  const data = await main();
  console.log(JSON.stringify({ ok: true, data, error: null }));
} catch (e) {
  const code = e instanceof Failure ? e.message : "INTERNAL_ERROR";
  process.exitCode =
    code === "INVALID_ARGUMENT"
      ? 2
      : ["SEND_DENIED", "TARGET_MISMATCH"].includes(code)
        ? 3
        : code === "SEND_UNKNOWN"
          ? 4
          : 1;
  console.log(JSON.stringify({ ok: false, data: null, error: { code } }));
}
