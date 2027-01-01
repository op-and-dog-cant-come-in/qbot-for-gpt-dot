import { QQBot } from "@tencent-connect/qqbot-nodejs";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  type DB,
  check,
  worker,
  receive,
  needsNotification,
  Failure,
  home,
} from "./store.ts";
import { dispatch } from "./notify.ts";
import { dotReader } from "./dot-reader.ts";

export async function start(db: DB) {
  const id = randomUUID();
  check(!worker(db).active, "ALREADY_RUNNING");
  const child = spawn(process.execPath, [process.argv[1], "_worker", id], {
    cwd: home,
    env: { ...process.env, QBOT_HOME: home },
    windowsHide: true,
    detached: true,
    stdio: "ignore",
  });
  let failed = false;
  child.on("error", () => {
    failed = true;
  });
  child.unref();
  for (let i = 0; i < 60 && !failed; i++) {
    await delay(100);
    const { active, row } = worker(db);
    if (row?.owner === id) {
      check(active, "DAEMON_FAILED");
      return { started: true, connection: row.connection };
    }
  }
  throw new Failure("START_UNCONFIRMED");
}
export async function restart(db: DB) {
  const { active, row } = worker(db);
  if (active) {
    db.prepare("UPDATE worker SET stop=1 WHERE owner=?").run(row!.owner);
    for (let i = 0; i < 300; i++) {
      await delay(200);
      const current = worker(db).row;
      if (current?.connection === "stopped") return start(db);
    }
    throw new Failure("STOP_TIMEOUT");
  }
  return start(db);
}
// The first event starts a fixed window. New arrivals never push it back.
export function notificationPump(
  sendBatch: () => Promise<boolean | undefined>,
  onError: (e: unknown) => void,
) {
  let timer: NodeJS.Timeout | undefined;
  let sending: Promise<void> | undefined;
  let again = false;
  let stopped = false;
  function poll() {
    if (stopped || sending || timer) return;
    sending = sendBatch()
      .then((more) => {
        if (more) again = true;
      })
      .catch(onError)
      .finally(() => {
        sending = undefined;
        if (again) {
          again = false;
          poll();
        }
      });
  }
  function wake() {
    if (stopped || timer) return;
    if (sending) {
      again = true;
      return;
    }
    timer = setTimeout(() => {
      timer = undefined;
      poll();
    }, 200);
  }
  function stop() {
    stopped = true;
    clearTimeout(timer);
    return sending;
  }
  return { wake, poll, stop };
}

export async function run(
  db: DB,
  appId: string,
  appSecret: string,
  id: string,
) {
  const bot = new QQBot({ appId, appSecret, intents: 1 << 25 });
  const claim = db
    .prepare(
      `INSERT INTO worker VALUES(1,?,?,'connecting',0,NULL)
 ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,beat=excluded.beat,connection='connecting',stop=0,fault=NULL
 WHERE worker.connection='stopped' OR worker.beat<?`,
    )
    .run(id, Date.now(), Date.now() - 15000);
  check(claim.changes, "ALREADY_RUNNING");
  db.exec("UPDATE messages SET mail='unknown' WHERE mail='sending'");
  const fault = (code: string) => {
    db.prepare("UPDATE worker SET fault=? WHERE owner=?").run(code, id);
  };
  const reader = dotReader();
  const pump = notificationPump(
    async () => {
      if (!db.prepare("SELECT 1 FROM worker WHERE owner=? AND stop=0").get(id))
        return;
      return dispatch(db, undefined, reader);
    },
    (err) => fault(err instanceof Failure ? err.message : "OUTBOX_ERROR"),
  );
  bot.on("message", (_, m) => {
    try {
      if (receive(db, appId, m) && needsNotification(m)) pump.wake();
    } catch {
      fault("STORE_FAILED");
    }
  });
  bot.on("error", () => fault("GATEWAY_ERROR"));
  let next = 0;
  const timer = setInterval(() => {
    const ok = db
      .prepare("UPDATE worker SET beat=?,connection=? WHERE owner=? AND stop=0")
      .run(Date.now(), bot.connectionState, id);
    if (!ok.changes) {
      pump.stop();
      bot.stop();
      return;
    }
    if (Date.now() >= next) {
      next = Date.now() + 10000;
      pump.poll();
    }
  }, 1000);
  process.once("SIGINT", () => bot.stop());
  process.once("SIGTERM", () => bot.stop());
  try {
    await bot.start();
  } catch {
    fault("START_FAILED");
  } finally {
    clearInterval(timer);
    await pump.stop();
    reader.close();
    db.prepare("UPDATE worker SET connection='stopped' WHERE owner=?").run(id);
  }
}
