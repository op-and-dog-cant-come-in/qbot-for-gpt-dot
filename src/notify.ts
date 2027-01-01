import { check, Failure, type DB } from "./store.ts";
import { gmail, mailStatus, validateIds } from "./mail.ts";
import { dot } from "./winapp.ts";

export type Mode = "mail" | "off" | "winapp";
export function notification(db: DB) {
  const row = db
    .prepare("SELECT * FROM notification_settings WHERE id=1")
    .get()!;
  const mode: Mode =
    (row.mode as Mode | null) ??
    (mailStatus() === "configured" ? "mail" : "off");
  const lastTiming =
    db
      .prepare(
        "SELECT mode,finishedAt,batchSize,queueMs,prepareMs,submitMs,confirmMs,totalMs FROM notification_timing WHERE id=1",
      )
      .get() ?? null;
  return {
    mode,
    lastError: row.lastError,
    lastSubmitted: row.lastSubmitted,
    lastTiming,
  };
}
export function selectMode(db: DB, mode: string) {
  check(["mail", "winapp", "off"].includes(mode));
  if (mode === "mail")
    check(mailStatus() === "configured", "MAIL_NOT_CONFIGURED");
  if (mode === "winapp")
    check(process.platform === "win32", "WINAPP_WINDOWS_ONLY");
  check(
    db
      .prepare(
        "UPDATE notification_settings SET mode=?,lastError=NULL,lastSubmitted=NULL WHERE id=1 AND NOT EXISTS(SELECT 1 FROM messages WHERE mail='sending')",
      )
      .run(mode).changes,
    "NOTIFICATION_BUSY",
  );
  return notification(db);
}

type Sender = (
  ids: string[],
  pending: () => boolean,
  mark: NonNullable<Parameters<typeof dot>[3]>,
) => Promise<void>;
export function desktopNotice(ids: string[]) {
  validateIds(ids);
  return `QQ 有 ${ids.length} 条新消息，请用 qbot 查看并按约定处理。事件 ID 为 ${ids.join("、")}`;
}
export async function dispatch(
  db: DB,
  driver?: Parameters<typeof dot>[1],
  reader?: Parameters<typeof dot>[4],
) {
  const { mode } = notification(db);
  if (mode !== "winapp") reader?.close();
  if (mode === "off") return;
  if (mode === "winapp") {
    return deliver(
      db,
      async (ids, pending, mark) => {
        await dot(desktopNotice(ids), driver, pending, mark, reader);
      },
      mode,
    );
  }
  const mail = gmail();
  check(mail, "MAIL_NOT_CONFIGURED");
  return deliver(db, mail.notify, mode);
}

// Legacy SQLite column "mail" is shared by all notification modes.
export async function deliver(db: DB, notify: Sender, mode: Mode = "mail") {
  const now = Date.now();
  db.prepare(
    "UPDATE messages SET mail='expired' WHERE mail='queued' AND receivedAt<?",
  ).run(new Date(now - 3600000).toISOString());
  const batch = db
    .prepare(
      `UPDATE messages SET mail='sending'
 WHERE rowid IN (SELECT rowid FROM messages WHERE mail='queued' AND state='pending' AND nextTry<=? ORDER BY rowid LIMIT 20)
 AND NOT EXISTS(SELECT 1 FROM messages WHERE mail='sending')
 AND (SELECT coalesce(mode,?) FROM notification_settings WHERE id=1)=?
 RETURNING eventId,tries,rowid,receivedAt`,
    )
    .all(now, mode, mode)
    .sort((a, b) => Number(a.rowid) - Number(b.rowid));
  if (!batch.length) return;
  const queueMs = Math.max(
    0,
    Date.now() - Date.parse(String(batch[0].receivedAt)),
  );
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  let writing: number | undefined = mode === "mail" ? 0 : undefined;
  let confirming: number | undefined;
  const ids = batch.map((r) => String(r.eventId));
  const pending = () =>
    ids.every((id) =>
      db
        .prepare(
          "SELECT 1 FROM messages WHERE eventId=? AND mail='sending' AND state='pending'",
        )
        .get(id),
    );
  let error: string | null = null;
  try {
    await notify(ids, pending, (stage) => {
      if (stage === "writing") writing = elapsed();
      else confirming = elapsed();
    });
  } catch (e) {
    error =
      e instanceof Failure
        ? e.message
        : mode === "mail"
          ? "SMTP_FAILED"
          : "WINAPP_UNAVAILABLE";
  }
  const unknown = error === "WINAPP_UNKNOWN" || error === "WINAPP_CHECK_DRAFT";
  const wait = mode === "winapp" && error && !unknown;
  const duration = elapsed();
  const finishedAt = new Date().toISOString();
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const row of batch) {
      const tries = Number(row.tries) + (wait ? 0 : 1);
      const status = !error
        ? "sent"
        : unknown
          ? "unknown"
          : wait || tries < 4
            ? "queued"
            : "failed";
      db.prepare(
        `UPDATE messages SET mail=CASE WHEN state!='pending' AND ?='queued' THEN 'cancelled' ELSE ? END,
 tries=?,nextTry=? WHERE eventId=? AND mail='sending'`,
      ).run(
        status,
        status,
        tries,
        Date.now() + (wait ? 15000 : 30000 * 2 ** (tries - 1)),
        row.eventId,
      );
    }
    db.prepare(
      "UPDATE notification_settings SET lastError=?,lastSubmitted=coalesce(?,lastSubmitted) WHERE id=1",
    ).run(error, error ? null : finishedAt);
    db.prepare(
      `INSERT OR REPLACE INTO notification_timing
       (id,mode,finishedAt,batchSize,queueMs,prepareMs,submitMs,confirmMs,totalMs)
       VALUES(1,?,?,?,?,?,?,?,?)`,
    ).run(
      mode,
      finishedAt,
      batch.length,
      queueMs,
      mode === "winapp" ? (writing ?? duration) : null,
      writing === undefined ? null : (confirming ?? duration) - writing,
      confirming === undefined ? null : duration - confirming,
      queueMs + duration,
    );
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  return batch.length === 20;
}
