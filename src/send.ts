import { type DB, ack, check, event, hash, Failure } from "./store.ts";
import { permitted } from "./contacts.ts";

type Params = {
  target: string;
  eventId?: string;
  text: string;
  type?: string;
  requestId: string;
  dry: boolean;
  autoAck?: boolean;
};
export const replyKey = (eventId: string) => "reply-" + eventId;
function transaction(db: DB, write: () => void) {
  db.exec("BEGIN IMMEDIATE");
  try {
    write();
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
export async function send(
  db: DB,
  p: Params,
  allow?: Map<string, { number: string; conversation: string }>,
  http = fetch,
) {
  const binding = (allow ?? permitted(db)).get(p.target);
  check(binding, "SEND_DENIED");
  const pendingId = p.autoAck ? p.eventId : undefined;
  if (p.autoAck) check(pendingId && p.requestId === replyKey(pendingId));
  const { conversation } = binding;
  const row = p.eventId
    ? event(db, p.eventId)
    : db
        .prepare(
          "SELECT peer FROM messages WHERE conversation=? UNION ALL SELECT peer FROM imported_groups WHERE conversation=? LIMIT 1",
        )
        .get(conversation, conversation);
  check(
    row && (!p.eventId || row.conversation === conversation),
    "TARGET_MISMATCH",
  );
  check(p.text.trim() && /^[a-zA-Z0-9_.:-]{1,120}$/.test(p.requestId));
  const type = p.type ?? "text";
  const message = encode(type, p.text, conversation.startsWith("group_"));
  const digest = hash(
    conversation,
    p.eventId ?? "",
    p.text,
    ...(type === "text" ? [] : [type]),
  );
  const previous = db
    .prepare("SELECT * FROM sent WHERE requestId=?")
    .get(p.requestId);
  if (previous) {
    check(previous.digest === digest, "REQUEST_CONFLICT");
    check(
      previous.status === "accepted",
      previous.status === "rejected" ? "SEND_REJECTED" : "SEND_UNKNOWN",
    );
    if (pendingId && !p.dry) ack(db, pendingId, "handled");
    return { status: "duplicate", messageId: previous.messageId };
  }
  if (p.eventId)
    check(
      row.state === "pending" || (!p.autoAck && row.state === "stored"),
      "EVENT_CLOSED",
    );
  if (p.dry)
    return {
      status: "preview",
      type,
      message,
      target: p.target,
      eventId: p.eventId,
      text: p.text,
    };
  const { appId, appSecret } = process.env;
  check(appId && appSecret, "CREDENTIALS_REQUIRED");
  const post = (path: string, body: object, token?: string) =>
    http("https://api.bot.qq.com" + path, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: "QQBot " + token } : {}),
      },
      body: JSON.stringify(body),
    });
  let token: string;
  try {
    const auth = await post("/app/getAppAccessToken", {
      appId,
      clientSecret: appSecret,
    });
    token = ((await auth.json()) as { access_token: string }).access_token;
    check(auth.ok && token);
  } catch {
    throw new Failure("AUTH_FAILED");
  }
  const scope = conversation.startsWith("group_") ? "groups" : "users";
  const body = {
    ...message,
    ...(p.eventId ? { msg_id: row.msgId, msg_seq: 1 } : {}),
  };
  // Authorization and pending state may have changed while fetching the token.
  transaction(db, () => {
    if (!allow)
      check(
        permitted(db).get(p.target)?.conversation === conversation,
        "SEND_DENIED",
      );
    if (pendingId)
      check(event(db, pendingId).state === "pending", "EVENT_CLOSED");
    const reserved = db
      .prepare("INSERT OR IGNORE INTO sent VALUES(?,?,'unknown',NULL)")
      .run(p.requestId, digest);
    check(reserved.changes, "REQUEST_CONFLICT");
  });
  let status = "unknown",
    messageId: string | null = null;
  try {
    const r = await post(
      "/v2/" + scope + "/" + encodeURIComponent(String(row.peer)) + "/messages",
      body,
      token,
    );
    if (r.ok) {
      const data = (await r.json()) as { id: string };
      if (typeof data.id === "string" && data.id) {
        status = "accepted";
        messageId = data.id;
      }
    } else if (r.status >= 400 && r.status < 500 && r.status !== 408)
      status = "rejected";
  } catch {
    /* Ambiguous transport failure. Never resend. */
  }
  transaction(db, () => {
    db.prepare("UPDATE sent SET status=?,messageId=? WHERE requestId=?").run(
      status,
      messageId,
      p.requestId,
    );
    if (pendingId && status === "accepted") ack(db, pendingId, "handled");
  });
  check(
    status === "accepted",
    status === "unknown" ? "SEND_UNKNOWN" : "SEND_REJECTED",
  );
  return { status, messageId, requestId: p.requestId, type };
}

export function encode(type: string, text: string, group: boolean) {
  if (type === "text") return { msg_type: 0, content: text };
  check(group, "UNSUPPORTED_FORMAT");
  if (type === "markdown") return { msg_type: 2, markdown: { content: text } };
  check(type === "card", "UNSUPPORTED_FORMAT");
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Failure("INVALID_CARD");
  }
  check(
    value && typeof value === "object" && Object.keys(value).length === 4,
    "INVALID_CARD",
  );
  const { title, description, url, imageUrl } = value;
  check(
    [title, description, url, imageUrl].every(
      (x) => typeof x === "string" && x.trim(),
    ) &&
      [...title].length <= 50 &&
      [...description].length <= 200,
    "INVALID_CARD",
  );
  for (const link of [url, imageUrl]) {
    const parsed = URL.parse(link);
    check(
      parsed?.protocol === "https:" && !parsed.username && !parsed.password,
      "INVALID_CARD",
    );
  }
  return {
    msg_type: 8,
    card: {
      type: "tuwen",
      content: { title, description, url, pic_url: imageUrl },
    },
  };
}
