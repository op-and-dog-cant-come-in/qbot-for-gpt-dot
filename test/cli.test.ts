import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { openStore, receive, bindings } from "../src/store.ts";
import { send } from "../src/send.ts";
import { deliver } from "../src/notify.ts";
import type { InboundMessage } from "@tencent-connect/qqbot-nodejs";

test("daemon, inbox, whitelist, preview, history and restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "qbot-"));
  const cli = (...args: string[]) =>
    JSON.parse(
      execFileSync(process.execPath, ["src/cli.ts", ...args], {
        env: {
          ...process.env,
          QBOT_HOME: dir,
          appId: "simulation",
          appSecret: "mock",
          SMTP_USER: "",
          SMTP_PASS: "",
          DOT_EMAIL: "",
          NODE_OPTIONS:
            "--no-warnings --import=" +
            new URL("fake.mjs", import.meta.url).href,
        },
        input: "测试\n",
        encoding: "utf8",
        timeout: 10000,
      }),
    ).data;
  async function stop() {
    cli("stop");
    for (let i = 0; i < 15; i++) {
      await sleep(150);
      if (!cli("status").active) return;
    }
    assert.fail("stop timeout");
  }
  try {
    cli("start");
    const items = cli("inbox");
    assert.equal(items.length, 2);
    assert.equal(cli("status").messages, 3);
    const { conversation, eventId } = items[0];
    const inspect = (...opts: string[]) =>
      cli("inspect", "--event-id", eventId, ...opts);
    const respond = (...opts: string[]) =>
      cli("respond", "--event-id", eventId, "--stdin", ...opts);
    assert.equal(inspect().target, null);
    assert.deepEqual(inspect("--context", "5").context, []);
    assert.throws(() => respond(), { stdout: /SEND_DENIED/ });
    assert.throws(() => inspect("--context", "51"), {
      stdout: /INVALID_ARGUMENT/,
    });
    const friend = items[1].eventId;
    const contact = (action: string, ...opts: string[]) =>
      cli("contact", action, "--target", "friend", ...opts);
    assert.equal(
      contact(
        "bind",
        "--kind",
        "user",
        "--number",
        "12345",
        "--event-id",
        friend,
      ).canSend,
      false,
    );
    assert.equal(cli("targets").length, 0);
    assert.equal(cli("inspect", "--event-id", friend).canSend, false);
    assert.equal(cli("history", "--target", "friend")[0].eventId, friend);
    assert.equal(cli("inbox", "--target", "friend").length, 1);
    assert.equal(contact("allow").canSend, true);
    assert.equal(cli("inspect", "--event-id", friend).target, "friend");
    assert.equal(cli("targets")[0].alias, "friend");
    assert.equal(contact("deny").canSend, false);
    assert.equal(contact("unbind").removed, true);
    assert.equal(
      cli("history", "--conversation", items[1].conversation).length,
      1,
    );
    assert.equal(
      cli("history", "--conversation", conversation, "--before", eventId)
        .length,
      1,
    );
    assert.equal(cli("get", "--event-id", eventId).content, "你好\n第二行");
    writeFileSync(
      join(dir, "allowlist.json"),
      JSON.stringify({ test: { conversation, number: "1234" } }),
    );
    assert.equal(
      cli(
        "reply",
        "--target",
        "test",
        "--event-id",
        eventId,
        "--stdin",
        "--request-id",
        "id",
        "--dry-run",
      ).text,
      "测试",
    );
    assert.deepEqual(inspect("--no-images").message, items[0]);
    assert.equal(existsSync(join(dir, "attachments")), false);
    const info = inspect("--context", "5");
    assert.equal(info.target, "test");
    assert.equal(info.canSend, true);
    assert.equal(info.connection, "connected");
    assert.equal(info.message.content, items[0].content);
    const [image, failed] = info.message.attachments;
    assert.equal(image.cached, false);
    assert.ok(existsSync(image.path));
    assert.equal(failed.error, "UNTRUSTED_ATTACHMENT_HOST");
    assert.equal(failed.path, undefined);
    assert.equal(inspect().message.attachments[0].cached, true);
    assert.equal(readdirSync(join(dir, "attachments")).length, 1);
    assert.equal(info.context[0].attachments[0].path, undefined);
    assert.doesNotMatch(JSON.stringify(info), /gchat\.qpic|example\.org/);
    assert.equal(info.context.length, 1);
    assert.equal(info.context[0].state, "stored");
    assert.deepEqual(inspect().context, []);
    assert.throws(() => respond("--target", "test"), {
      stdout: /INVALID_ARGUMENT/,
    });
    assert.throws(() => respond("--request-id", "other"), {
      stdout: /INVALID_ARGUMENT/,
    });
    assert.equal(respond("--dry-run").status, "preview");
    assert.equal(inspect().sendStatus, null);
    const sent = respond();
    assert.equal(sent.messageId, "group-reply");
    assert.equal(sent.status, "accepted");
    assert.equal(sent.state, "handled");
    assert.equal(sent.requestId, "reply-" + eventId);
    assert.equal(respond().status, "duplicate");
    assert.equal(inspect().sendStatus, "accepted");
    assert.equal(inspect().message.state, "handled");
    assert.deepEqual(inspect().message.attachments, items[0].attachments);
    await stop();
    cli("start");
    assert.equal(cli("inbox").length, 1);
    assert.equal(cli("status").messages, 3);
  } finally {
    await stop();
    await sleep(200);
    rmSync(dir, { recursive: true, force: true });
  }
});
function fixture() {
  const db = openStore("mock", true);
  const m = {
    kind: "c2c",
    author: { id: "private" },
    rawEventType: "C2C_MESSAGE_CREATE",
    content: "secret",
    messageId: "1",
  } as InboundMessage;
  const eventId = receive(db, "mock", m)!;
  assert.equal(receive(db, "mock", m), null);
  const conversation = String(
    db.prepare("SELECT conversation FROM messages").get()!.conversation,
  );
  return { db, eventId, conversation };
}
test("outbox sends IDs only, retries and deduplicates", async () => {
  const { db, eventId } = fixture();
  await deliver(db, async () => {
    throw Error();
  });
  assert.equal(db.prepare("SELECT tries FROM messages").get()!.tries, 1);
  db.exec("UPDATE messages SET nextTry=0");
  const received: string[] = [];
  for (let i = 0; i < 2; i++)
    await deliver(db, async (ids) => {
      received.push(...ids);
    });
  assert.deepEqual(received, [eventId]);
});
test("denied, wrong target, accepted, duplicate, conflict, unknown", async () => {
  process.env.appId = "mock";
  process.env.appSecret = "mock";
  const { db, eventId, conversation } = fixture();
  const p = {
    eventId,
    target: "friend",
    text: "ok",
    requestId: "first",
    dry: false,
  };
  const list = bindings("nonexistent.invalid");
  let n = 0;
  const http: typeof fetch = async (url, opts) => {
    if (String(url).endsWith("getAppAccessToken"))
      return Response.json({ access_token: "token" });
    n++;
    assert.match(String(url), /users\/private\/messages$/);
    assert.equal(JSON.parse(String(opts?.body)).msg_id, "1");
    if (n > 1) throw Error("timeout");
    return Response.json({ id: "accepted-id" });
  };
  const run = () => send(db, p, list, http);
  await assert.rejects(run, /SEND_DENIED/);
  list.set("friend", { conversation: "wrong", number: "123" });
  await assert.rejects(run, /TARGET_MISMATCH/);
  list.set("friend", { conversation, number: "123" });
  assert.equal((await run()).status, "accepted");
  assert.equal((await run()).status, "duplicate");
  p.text = "changed";
  await assert.rejects(run, /REQUEST_CONFLICT/);
  p.requestId = "second";
  await assert.rejects(run, /SEND_UNKNOWN/);
  await assert.rejects(run, /SEND_UNKNOWN/);
  assert.equal(n, 2);
});

test("respond leaves rejected and uncertain events pending without retrying", async () => {
  process.env.appId = process.env.appSecret = "mock";
  for (const [code, error] of [
    [400, "SEND_REJECTED"],
    [503, "SEND_UNKNOWN"],
  ] as const) {
    const { db, eventId, conversation } = fixture();
    const list = new Map([["friend", { conversation, number: "123" }]]);
    let posts = 0;
    const run = () =>
      send(
        db,
        {
          autoAck: true,
          eventId,
          target: "friend",
          text: "ok",
          requestId: "reply-" + eventId,
          dry: false,
        },
        list,
        async (url) => {
          if (String(url).endsWith("getAppAccessToken"))
            return Response.json({ access_token: "mock" });
          posts++;
          return new Response(null, { status: code });
        },
      );
    for (let i = 0; i < 2; i++) await assert.rejects(run, new RegExp(error));
    assert.equal(posts, 1);
    assert.equal(
      db.prepare("SELECT state FROM messages").get()?.state,
      "pending",
    );
  }
});

test("respond checks pending after auth and recovers an accepted reply without resending", async () => {
  process.env.appId = process.env.appSecret = "mock";
  const { db, eventId, conversation } = fixture();
  const list = new Map([["friend", { conversation, number: "123" }]]);
  const p = {
    autoAck: true,
    eventId,
    target: "friend",
    text: "ok",
    requestId: "reply-" + eventId,
    dry: false,
  };
  await assert.rejects(
    send(db, p, list, async () => {
      db.exec("UPDATE messages SET state='ignored'");
      return Response.json({ access_token: "mock" });
    }),
    /EVENT_CLOSED/,
  );
  assert.equal(db.prepare("SELECT * FROM sent").get(), undefined);
  db.exec("UPDATE messages SET state='stored'");
  await assert.rejects(send(db, { ...p, dry: true }, list), /EVENT_CLOSED/);
  db.exec("UPDATE messages SET state='pending'");
  await send(db, { ...p, autoAck: false }, list, async () =>
    Response.json({ access_token: "mock", id: "sent" }),
  );
  const offline = async () => {
    throw Error("unexpected retry");
  };
  await assert.rejects(
    send(db, { ...p, text: "changed" }, list, offline),
    /REQUEST_CONFLICT/,
  );
  await send(db, { ...p, dry: true }, list, offline);
  assert.equal(
    db.prepare("SELECT state FROM messages").get()?.state,
    "pending",
  );
  assert.equal((await send(db, p, list, offline)).status, "duplicate");
  assert.equal(
    db.prepare("SELECT mail FROM messages").get()?.mail,
    "cancelled",
  );
});

test("Gmail verification sends nothing and notification carries no chat text", async (t) => {
  const { default: nodemailer } = await import("nodemailer");
  const { gmail } = await import("../src/mail.ts");
  const letters: any[] = [];
  t.mock.method(nodemailer, "createTransport", (options: any) => {
    assert.equal(options.host, "smtp.gmail.com");
    assert.equal(options.secure, true);
    return {
      verify: async () => true,
      sendMail: async (letter: any) => letters.push(letter),
    };
  });
  const saved = { ...process.env };
  try {
    Object.assign(process.env, {
      SMTP_USER: "test@example.com",
      SMTP_PASS: "abcd efgh ijkl mnop",
      DOT_EMAIL: "dot@example.com",
    });
    const mail = gmail()!;
    await mail.verify();
    assert.equal(letters.length, 0);
    const { db, eventId } = fixture();
    await deliver(db, mail.notify);
    assert.equal(letters.length, 1);
    assert.equal(letters[0].to, "dot@example.com");
    assert.deepEqual(JSON.parse(letters[0].text).eventIds, [eventId]);
    assert.doesNotMatch(JSON.stringify(letters), /secret|private|abcd/);
  } finally {
    for (const key of ["SMTP_USER", "SMTP_PASS", "DOT_EMAIL"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

test("QQ full group scope uses is_you, not every bot mention", () => {
  const db = openStore("mock", true);
  for (const [i, is_you] of [false, true].entries()) {
    const msg = {
      kind: "group",
      groupOpenid: "g",
      messageId: String(i),
      author: { id: "u" },
      content: "<@member> 测试",
      rawEventType: "GROUP_MESSAGE_CREATE",
      mentions: [{ bot: true, id: "member", is_you }],
    } as unknown as InboundMessage;
    const id = receive(db, "mock", msg);
    const row = db
      .prepare("select state,mail from messages where eventId=?")
      .get(id);
    assert.equal(row?.state, is_you ? "pending" : "stored");
    assert.equal(row?.mail, is_you ? "queued" : "none");
  }
});
test("invalid Gmail config does not prevent status", () => {
  const dir = mkdtempSync(join(tmpdir(), "qbot-mail-"));
  try {
    const result = execFileSync(process.execPath, ["src/cli.ts", "status"], {
      env: {
        ...process.env,
        QBOT_HOME: dir,
        appId: "mock",
        SMTP_USER: "test@example.com",
        SMTP_PASS: "invalid",
        DOT_EMAIL: "dot@example.com",
        NODE_NO_WARNINGS: "1",
      },
      encoding: "utf8",
    });
    assert.equal(JSON.parse(result).data.mailConfig, "invalid");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
