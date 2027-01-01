import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import { notificationPump } from "../src/daemon.ts";
import { openStore, receive, Failure } from "../src/store.ts";
import {
  deliver,
  dispatch,
  selectMode,
  notification,
  desktopNotice,
} from "../src/notify.ts";
import { envelope } from "../src/mail.ts";
import { uiEnvironment, type Snapshot } from "../src/dot-reader.ts";
import { dot } from "../src/winapp.ts";
import type { InboundMessage } from "@tencent-connect/qqbot-nodejs";

test("notifications coalesce for 200ms, serialize bursts and cancel on stop", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = Promise.withResolvers<boolean>();
  let calls = 0;
  const pump = notificationPump(async () => {
    calls++;
    if (calls === 1) return first.promise;
    return false;
  }, assert.fail);
  pump.wake();
  t.mock.timers.tick(199);
  pump.wake();
  pump.poll();
  assert.equal(calls, 0);
  t.mock.timers.tick(1);
  assert.equal(calls, 1);
  pump.wake();
  pump.wake();
  t.mock.timers.tick(1000);
  assert.equal(calls, 1);
  first.resolve(false);
  await flush();
  assert.equal(calls, 2);
  pump.wake();
  await pump.stop();
  t.mock.timers.tick(500);
  pump.poll();
  assert.equal(calls, 2);
});

test("fallback drains full batches and respects retry deadlines", async () => {
  const { db } = fixture();
  for (let i = 2; i <= 21; i++)
    receive(db, "fake", {
      kind: "c2c",
      author: { id: "private-user" },
      content: "private",
      messageId: String(i),
      rawEventType: "C2C_MESSAGE_CREATE",
    } as InboundMessage);
  const batches: number[] = [];
  const pump = notificationPump(
    () =>
      deliver(
        db,
        async (ids) => {
          batches.push(ids.length);
          if (batches.length === 1) throw new Failure("WINAPP_NO_WINDOW");
        },
        "winapp",
      ),
    assert.fail,
  );
  pump.poll();
  await flush();
  assert.deepEqual(batches, [20, 1]);
  pump.poll();
  await flush();
  assert.deepEqual(batches, [20, 1]);
  db.exec("UPDATE messages SET nextTry=0");
  pump.poll();
  await flush();
  assert.deepEqual(batches, [20, 1, 20]);
  await pump.stop();
});

function fixture() {
  const db = openStore("fake", true);
  const id = receive(db, "fake", {
    kind: "c2c",
    author: { id: "private-user" },
    content: "private",
    messageId: "1",
    rawEventType: "C2C_MESSAGE_CREATE",
  } as InboundMessage)!;
  db.exec("UPDATE notification_settings SET mode='winapp'");
  const row = () => db.prepare("SELECT mail,tries FROM messages").get()!;
  return { db, id, row };
}
test("only selected mode handles pending events and cannot switch mid-send", async () => {
  const { db, id, row } = fixture();
  let calls = 0;
  const sender = async (ids: string[]) => {
    calls++;
    assert.deepEqual(JSON.parse(envelope(ids)).eventIds, [id]);
    assert.doesNotMatch(envelope(ids), /private/);
    assert.throws(() => selectMode(db, "off"), /NOTIFICATION_BUSY/);
    await deliver(db, sender, "winapp");
  };
  await deliver(db, sender, "mail");
  assert.equal(calls, 0);
  await deliver(db, sender, "winapp");
  assert.equal(row().mail, "sent");
  assert.equal(calls, 1);
  assert.equal(selectMode(db, "off").mode, "off");
  assert.throws(() => selectMode(db, "all"));
  assert.throws(() => envelope(["private text"]));
});
test("offline and non-Dot wait without losing events, stale events expire", async () => {
  const { db, row } = fixture();
  await deliver(
    db,
    async () => {
      throw new Failure("WINAPP_NOT_DOT");
    },
    "winapp",
  );
  assert.equal(row().mail, "queued");
  assert.equal(row().tries, 0);
  assert.equal(notification(db).lastError, "WINAPP_NOT_DOT");
  assert.equal(notification(db).lastTiming?.submitMs, null);
  assert.equal(notification(db).lastTiming?.confirmMs, null);
  selectMode(db, "off");
  await dispatch(db);
  assert.equal(row().mail, "queued");
  db.exec("UPDATE messages SET receivedAt='2000-01-01',nextTry=0");
  await deliver(db, async () => {}, "mail");
  assert.equal(row().mail, "expired");
});
function cachedMock() {
  const state = {
    draft: "",
    change: false,
    secondDot: false,
    ambiguous: false,
    submits: 0,
    writes: 0,
    lastText: "",
  };
  let captured = false;
  const counts = { captures: 0, closes: 0 };
  const reader = {
    async probe(): Promise<Snapshot> {
      if (state.secondDot) throw new Failure("WINAPP_AMBIGUOUS");
      const cached = captured;
      if (!cached) counts.captures++;
      captured = true;
      return {
        window: state.change && state.writes ? 42 : 25,
        identity: "edit-1",
        edit: "消息",
        cached,
        minimized: true,
        text: state.draft + "\n",
        buttons: state.draft ? ["发送"] : [],
      };
    },
    async act(
      _signal: AbortSignal,
      action: "write" | "invoke",
      target: Snapshot,
      value: string,
    ) {
      assert.equal(target.window, 25);
      if (action === "write") {
        state.writes++;
        state.draft = state.lastText = value;
      } else {
        state.submits++;
        if (state.ambiguous) throw Error("uncertain");
        state.draft = "";
      }
    },
    close() {
      counts.closes++;
      captured = false;
    },
  };
  return { state, reader, counts, send: () => dot(reader, "测试提醒") };
}
test("desktop checks are read-only and use the same driver as dispatch", async () => {
  const { db, row, id } = fixture();
  const { reader, state } = cachedMock();
  assert.deepEqual(await dot(reader), { ready: true, minimized: true });
  assert.equal(state.writes, 0);
  assert.equal(notification(db).lastTiming, null);
  assert.throws(() => desktopNotice(["private text"]));
  await dispatch(db, reader);
  assert.equal(row().mail, "sent");
  assert.equal(
    state.lastText,
    "QQ 有 1 条新消息，请用 qbot 查看并按约定处理。事件 ID 为 " + id,
  );
  assert.equal(state.submits, 1);
  assert.ok(notification(db).lastSubmitted);
  const timing = notification(db).lastTiming!;
  assert.equal(timing.mode, "winapp");
  assert.equal(timing.batchSize, 1);
  assert.equal(timing.finishedAt, notification(db).lastSubmitted);
  const parts = [
    timing.queueMs,
    timing.prepareMs,
    timing.submitMs,
    timing.confirmMs,
  ];
  assert.ok(parts.every((ms) => typeof ms === "number" && ms >= 0));
  assert.equal(
    timing.totalMs,
    parts.map(Number).reduce((a, b) => a + b),
  );
  assert.doesNotMatch(JSON.stringify(timing), /evt_|private/);
  await dispatch(db, reader);
  assert.equal(state.submits, 1);
});

test("desktop delivery protects drafts and never repeats ambiguous clicks", async () => {
  for (const scenario of ["offline", "draft", "change", "ambiguous"]) {
    const { db, row } = fixture();
    const { reader, state } = cachedMock();
    selectMode(db, "winapp");
    if (scenario === "offline")
      reader.probe = async () => {
        throw new Failure("WINAPP_UNAVAILABLE");
      };
    if (scenario === "draft") state.draft = "private";
    if (scenario === "change") state.change = true;
    if (scenario === "ambiguous") state.ambiguous = true;
    await dispatch(db, reader);
    if (scenario === "offline" || scenario === "draft") {
      assert.equal(row().mail, "queued");
      assert.equal(state.writes, 0);
    } else {
      assert.equal(row().mail, "unknown");
      assert.equal(state.writes, 1);
      db.exec("UPDATE messages SET nextTry=0");
      await dispatch(db, reader);
      assert.equal(state.writes, 1);
    }
    assert.equal(state.submits, scenario === "ambiguous" ? 1 : 0);
  }
});

test("persistent reader reuses Dot across sends", async () => {
  const { state, send, counts } = cachedMock();
  for (let i = 0; i < 2; i++)
    assert.deepEqual(await send(), { submitted: true });
  assert.equal(counts.captures, 1);
  assert.equal(state.submits, 2);
  state.draft = "user draft";
  await assert.rejects(send(), /WINAPP_DRAFT/);
  assert.equal(state.writes, 2);
  assert.equal(state.draft, "user draft");
  state.draft = "";
  await send();
  assert.equal(counts.captures, 2);
});

test("persistent reader rejects multiple windows and never switches windows after writing", async () => {
  const { state, counts, send } = cachedMock();
  state.secondDot = true;
  await assert.rejects(send(), /WINAPP_AMBIGUOUS/);
  assert.equal(state.writes, 0);
  state.secondDot = false;
  state.change = true;
  await assert.rejects(send(), /WINAPP_CHECK_DRAFT/);
  assert.equal(state.writes, 1);
  assert.equal(state.submits, 0);
  assert.equal(counts.closes, 2);
});

test("loss of UIA after writing preserves the draft and stops", async () => {
  const { state, reader, send } = cachedMock();
  const probe = reader.probe;
  reader.probe = async () => {
    if (state.draft) throw new Failure("WINAPP_UNAVAILABLE");
    return probe();
  };
  await assert.rejects(send(), /WINAPP_CHECK_DRAFT/);
  assert.equal(state.writes, 1);
  assert.equal(state.submits, 0);
});
test("pending state is checked before writing and before clicking", async () => {
  const { state, reader } = cachedMock();
  await assert.rejects(
    dot(reader, "test", () => false),
    /NOT_PENDING/,
  );
  assert.equal(state.writes, 0);
  await assert.rejects(
    dot(reader, "test", () => !state.writes),
    /WINAPP_CHECK_DRAFT/,
  );
  assert.equal(state.submits, 0);
});
test("UIA helper receives no QQ or mail secrets", () => {
  const env = uiEnvironment();
  for (const key of [
    "appId",
    "appSecret",
    "SMTP_USER",
    "SMTP_PASS",
    "DOT_EMAIL",
  ])
    assert.equal(env[key], undefined);
});
