import test from "node:test";
import assert from "node:assert/strict";
import type { InboundMessage } from "@tencent-connect/qqbot-nodejs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "qbot-contact-"));
process.env.QBOT_HOME = dir;
const { openStore, receive } = await import("../src/store.ts");
const { manage, contacts } = await import("../src/contacts.ts");
const { send, encode } = await import("../src/send.ts");
test("aliases, permission changes and group wire formats", async () => {
  const db = openStore("test", true);
  try {
    const receiveGroup = (peer: string) =>
      receive(db, "test", {
        kind: "group",
        messageId: "test",
        groupOpenid: peer,
        author: { id: "u" },
        content: "test",
        rawEventType: "GROUP_AT_MESSAGE_CREATE",
      } as InboundMessage)!;
    const a = receiveGroup("a"),
      b = receiveGroup("b");
    const details = { kind: "group", number: "12345", eventId: a };
    const alias = "example";
    assert.throws(
      () => manage(db, "bind", alias, { ...details, kind: "user" }),
      /SCOPE_MISMATCH/,
    );
    manage(db, "bind", alias, details);
    assert.throws(
      () => manage(db, "bind", "other", { ...details, eventId: b }),
      /CONTACT_CONFLICT/,
    );
    assert.throws(
      () => manage(db, "bind", "other", { ...details, number: "456" }),
      /CONTACT_CONFLICT/,
    );
    const params = {
      target: alias,
      eventId: a,
      requestId: "one",
      text: "# 你好",
      type: "markdown",
      dry: true,
    };
    await assert.rejects(send(db, params), /SEND_DENIED/);
    manage(db, "allow", alias);
    assert.throws(() => manage(db, "unbind", alias), /REVOKE_FIRST/);
    await assert.rejects(
      send(db, { ...params, eventId: b }),
      /TARGET_MISMATCH/,
    );
    const preview = await send(db, params);
    assert.deepEqual(preview.message, {
      msg_type: 2,
      markdown: { content: "# 你好" },
    });
    process.env.appId = "test";
    process.env.appSecret = "dummy";
    const mock: typeof fetch = async (url, opts) => {
      if (String(url).endsWith("getAppAccessToken"))
        return Response.json({ access_token: "test" });
      assert.match(String(url), /groups\/a\/messages$/);
      assert.deepEqual(JSON.parse(String(opts?.body)), {
        ...preview.message,
        msg_id: "test",
        msg_seq: 1,
      });
      return Response.json({ id: "sent" });
    };
    const live = { ...params, dry: false };
    assert.equal((await send(db, live, undefined, mock)).status, "accepted");
    await assert.rejects(
      send(db, { ...live, type: "text" }, undefined, mock),
      /REQUEST_CONFLICT/,
    );
    await assert.rejects(
      send(db, { ...live, requestId: "two" }, undefined, async () => {
        manage(db, "deny", alias);
        return Response.json({ access_token: "test" });
      }),
      /SEND_DENIED/,
    );
    assert.equal(contacts(db).get(alias)?.canSend, false);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("cards validate structure, protocol and scope", () => {
  const input = {
    title: "测试",
    description: "说明",
    url: "https://example.org",
    imageUrl: "https://example.org/example.jpg",
  };
  const card = JSON.stringify(input);
  assert.deepEqual(encode("card", card, true), {
    msg_type: 8,
    card: {
      type: "tuwen",
      content: {
        title: "测试",
        description: "说明",
        url: input.url,
        pic_url: input.imageUrl,
      },
    },
  });
  for (const bad of [
    "{}",
    "invalid",
    card.replace("https:", "file:"),
    card.replace("测试", "x".repeat(51)),
  ])
    assert.throws(() => encode("card", bad, true), /INVALID_CARD/);
  assert.throws(() => encode("card", card, false), /UNSUPPORTED_FORMAT/);
});

test("verified legacy group works before first message and matches subsequent WS events", async () => {
  const db = openStore("test", true);
  process.env.appId = "test";
  const details = {
    kind: "group" as const,
    number: "12345",
    verifiedGroup: { appId: "wrong", groupOpenid: "fake" },
  };
  assert.throws(
    () => manage(db, "bind", "example", details),
    /INVALID_GROUP_BINDING/,
  );
  details.verifiedGroup.appId = "test";
  manage(db, "bind", "example", details);
  const p = { target: "example", requestId: "test", text: "hello", dry: true };
  await assert.rejects(send(db, p), /SEND_DENIED/);
  manage(db, "allow", "example");
  assert.equal((await send(db, p)).status, "preview");
  assert.equal(db.prepare("SELECT count(*) n FROM messages").get()?.n, 0);
  const eventId = receive(db, "test", {
    kind: "group",
    groupOpenid: "fake",
    author: { id: "member" },
    messageId: "msg",
    rawEventType: "GROUP_AT_MESSAGE_CREATE",
    content: "test",
  } as InboundMessage)!;
  assert.equal((await send(db, { ...p, eventId })).status, "preview");
  manage(db, "deny", "example");
  manage(db, "unbind", "example");
  assert.equal(
    db.prepare("SELECT count(*) n FROM imported_groups").get()?.n,
    0,
  );
  db.close();
});
