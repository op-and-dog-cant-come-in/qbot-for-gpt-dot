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
import { dot, probeText, matchesNotice } from "../src/winapp.ts";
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

function mock() {
  const state = {
    name: "dot",
    draft: "",
    submits: 0,
    writes: 0,
    duplicate: false,
    secondDot: false,
    change: false,
    ambiguous: false,
    missing: false,
  };
  const result = async (data: object) => ({
    stdout: JSON.stringify(data),
    exitCode: 0,
    stderr: "",
  });
  const button = {
    type: "Button",
    name: "发送",
    selector: "b",
    isInvokable: true,
  };
  const edit = {
    type: "Edit",
    name: "消息",
    selector: "e",
    isEditable: true,
    className: "ProseMirror",
  };
  const driver = {
    uiListWindows: () =>
      result([
        { processName: "ChatGPT", hwnd: 7 },
        { processName: "ChatGPT", hwnd: 25 },
      ]),
    uiSearch: ({ type, window }: any) => {
      if (window === 7 && type === "Document")
        return result({
          matches: [
            {
              type,
              name: state.secondDot ? "Dot" : "Codex",
              selector: "doc-other",
              isEnabled: true,
              isOffscreen: false,
            },
          ],
        });
      assert.equal(window, 25);
      const rows =
        type === "Document"
          ? [{ type, name: state.name, selector: "doc" }]
          : type === "Edit"
            ? state.duplicate
              ? [edit, edit]
              : [edit]
            : state.draft && !state.missing
              ? [button]
              : [];
      return result({
        matches: rows.map((x) => ({
          ...x,
          isEnabled: true,
          isOffscreen: false,
        })),
        hasMore: false,
      });
    },
    uiGetValue: () => result({ text: (state.draft || "发送消息") + "\n" }),
    uiSetValue: ({ value }: any) => {
      state.writes++;
      state.draft = value;
      if (state.change) state.name = "project";
      return result({});
    },
    uiInvoke: () => {
      state.submits++;
      if (state.ambiguous) throw Error("private");
      state.draft = "";
      return result({});
    },
  };
  return { state, driver };
}
function cachedMock() {
  const { driver, state } = mock();
  let captured = false;
  const counts = { captures: 0, closes: 0, probes: 0 };
  const reader = {
    async probe() {
      counts.probes++;
      if (state.secondDot) throw new Failure("WINAPP_AMBIGUOUS");
      const cached = captured;
      if (!cached) counts.captures++;
      captured = true;
      return {
        window: state.name === "dot" ? 25 : 42,
        identity: "edit-1",
        edit: "消息",
        cached,
        text: state.draft + "\n",
        buttons: state.draft ? ["发送"] : [],
      };
    },
    close() {
      counts.closes++;
      captured = false;
    },
  };
  return {
    driver,
    state,
    reader,
    counts,
    send: () => dot(probeText, driver, undefined, undefined, reader),
  };
}

test("persistent reader reuses Dot across sends without legacy window searches", async (t) => {
  const { driver, state, send, counts } = cachedMock();
  const list = t.mock.method(driver, "uiListWindows");
  const search = t.mock.method(driver, "uiSearch");
  for (let i = 0; i < 2; i++)
    assert.deepEqual(await send(), { submitted: true });
  assert.equal(counts.captures, 1);
  assert.equal(state.submits, 2);
  assert.equal(list.mock.callCount(), 0);
  assert.equal(search.mock.callCount(), 0);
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

test("reader loss only falls back before writing and never repeats an ambiguous click", async () => {
  const { state, reader, send } = cachedMock();
  const probe = reader.probe;
  reader.probe = async () => {
    throw new Failure("WINAPP_UNAVAILABLE");
  };
  await send();
  assert.equal(state.submits, 1);
  reader.probe = async () =>
    state.draft ? Promise.reject(new Failure("WINAPP_UNAVAILABLE")) : probe();
  await assert.rejects(send(), /WINAPP_CHECK_DRAFT/);
  assert.equal(state.writes, 2);
  assert.equal(state.submits, 1);
  state.draft = "";
  state.ambiguous = true;
  reader.probe = probe;
  await assert.rejects(send(), /WINAPP_UNKNOWN/);
  assert.equal(state.submits, 2);
  assert.equal(state.writes, 3);
});

test("desktop check is read-only, sends once on Dot only", async () => {
  const { driver, state } = mock();
  assert.deepEqual(await dot(undefined, driver), { ready: true });
  assert.equal(state.writes, 0);
  assert.deepEqual(await dot(probeText, driver), { submitted: true });
  assert.equal(state.submits, 1);
});
test("rejects wrong chat, draft, ambiguity and UI changes", async () => {
  for (const [params, code] of [
    [{ name: "Project with Dot" }, "NOT_DOT"],
    [{ draft: "private" }, "DRAFT"],
    [{ duplicate: true }, "NO_EDITOR"],
    [{ secondDot: true }, "AMBIGUOUS"],
    [{ change: true }, "CHECK_DRAFT"],
    [{ missing: true }, "CHECK_DRAFT"],
  ] as const) {
    const { driver, state } = mock();
    Object.assign(state, params);
    await assert.rejects(dot(probeText, driver), new RegExp("WINAPP_" + code));
    assert.equal(state.submits, 0);
    if (code !== "CHECK_DRAFT") assert.equal(state.writes, 0);
  }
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
test("unknown submit never retries", async () => {
  const { db, row } = fixture();
  const { driver, state } = mock();
  state.ambiguous = true;
  const send = async (ids: string[]) => {
    await dot(envelope(ids), driver);
  };
  await deliver(db, send, "winapp");
  assert.equal(row().mail, "unknown");
  db.exec("UPDATE messages SET nextTry=0");
  await deliver(db, send, "winapp");
  assert.equal(state.submits, 1);
});

test("daemon dispatch sends only an event envelope to the separate Dot window", async (t) => {
  const { db, row, id } = fixture();
  assert.equal(notification(db).lastTiming, null);
  const { driver, state } = mock();
  let text = "";
  const write = driver.uiSetValue;
  t.mock.method(driver, "uiSetValue", (args: any) => {
    assert.equal(args.window, 25);
    text = args.value;
    return write(args);
  });
  await dispatch(db, driver);
  assert.equal(row().mail, "sent");
  assert.equal(
    text,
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
  await dispatch(db, driver);
  assert.equal(state.submits, 1);
});

test("WinApp recognizes split event text even if invoke loses its response", async () => {
  const { id } = fixture();
  const { state, driver } = mock();
  state.ambiguous = true;
  const search = driver.uiSearch;
  driver.uiSearch = async (opts) => {
    if (opts.type === "Text")
      return {
        stdout: JSON.stringify({
          matches: [
            { type: "Text", name: "事件 ID 为 " },
            { type: "Text", name: id },
          ],
        }),
        exitCode: 0,
        stderr: "",
      };
    return search(opts);
  };
  assert.deepEqual(await dot(desktopNotice([id]), driver), { submitted: true });
  assert.equal(state.submits, 1);
  assert.equal(
    matchesNotice(desktopNotice([id]), [{ type: "Edit", name: id }]),
    false,
  );
  assert.equal(
    matchesNotice(desktopNotice([id]), [{ type: "Text", name: "evt_wrong" }]),
    false,
  );
  assert.throws(() => desktopNotice(["untrusted"]));
});

test("background driver hides all processes, preserves arguments and normalizes empty searches", async () => {
  const { backgroundDriver } = await import("../src/hidden-winapp.ts");
  const calls: string[] = [];
  const driver = backgroundDriver(async (_exe, args, options) => {
    assert.equal(options.windowsHide, true);
    assert.equal(options.shell, false);
    assert.equal(options.env.appSecret, undefined);
    calls.push(args[1]);
    if (args[1] === "search")
      throw Object.assign(new Error(), {
        code: 1,
        stdout: '{"matchCount":0,"matches":[]}',
      });
    if (args[1] === "set-value") assert.equal(args[3], '中文 "$test"');
    return { stdout: "{}", stderr: "" };
  });
  await driver.uiListWindows({ app: "ChatGPT" });
  const result = await driver.uiSearch({ window: 2, type: "Document" });
  assert.deepEqual(JSON.parse(result.stdout).matches, []);
  await driver.uiGetValue({ window: 2, selector: "test" });
  await driver.uiSetValue({
    window: 2,
    selector: "test",
    value: '中文 "$test"',
  });
  await driver.uiInvoke({ window: 2, selector: "test" });
  assert.deepEqual(calls, [
    "list-windows",
    "search",
    "get-value",
    "set-value",
    "invoke",
  ]);
});
