import { bindings, check, event, hash, type DB } from "./store.ts";

type Contact = {
  alias: string;
  conversation: string;
  number: string;
  canSend: boolean;
  source: "local" | "file";
};
export function contacts(db: DB, file = bindings()) {
  const all = new Map<string, Contact>();
  for (const row of db.prepare("SELECT * FROM contacts ORDER BY alias").all()) {
    const alias = String(row.alias);
    all.set(alias, {
      alias,
      conversation: String(row.conversation),
      number: String(row.number),
      canSend: !!row.canSend,
      source: "local",
    });
  }
  for (const [alias, b] of file) {
    // Old allowlist files grant send permission. Never silently merge conflicting identities.
    check(
      !all.has(alias) &&
        ![...all.values()].some(
          (x) =>
            x.conversation === b.conversation ||
            (scope(x) === scope(b) && x.number === b.number),
        ),
      "CONTACT_CONFLICT",
    );
    all.set(alias, { alias, ...b, canSend: true, source: "file" });
  }
  return all;
}
const scope = (b: { conversation: string }) =>
  b.conversation.startsWith("group_") ? "group" : "user";
export function summary(c: Contact) {
  return {
    alias: c.alias,
    conversation: c.conversation,
    kind: scope(c),
    canSend: c.canSend,
    source: c.source,
  };
}
export function forConversation(db: DB, conversation: string) {
  return [...contacts(db).values()].find(
    (c) => c.conversation === conversation,
  );
}
export function lookup(db: DB, alias: string) {
  const c = contacts(db).get(alias);
  check(c, "CONTACT_NOT_FOUND");
  return c;
}
export function manage(
  db: DB,
  action: string,
  alias: string,
  details?:
    | { number: string; eventId: string; kind: string }
    | {
        number: string;
        kind: "group";
        verifiedGroup: { appId: string; groupOpenid: string };
      },
) {
  check(/^[a-zA-Z][\w-]{0,63}$/.test(alias));
  db.exec("BEGIN IMMEDIATE");
  try {
    const all = contacts(db);
    const current = all.get(alias);
    if (action === "bind" && details) {
      const { number, kind } = details;
      check(/^\d{1,24}$/.test(number));
      const imported =
        "verifiedGroup" in details ? details.verifiedGroup : null;
      if (imported)
        check(
          imported.appId === process.env.appId &&
            typeof imported.groupOpenid === "string" &&
            imported.groupOpenid.length > 0,
          "INVALID_GROUP_BINDING",
        );
      const conversation =
        "eventId" in details
          ? String(event(db, details.eventId).conversation)
          : "group_" +
            hash(
              details.verifiedGroup.appId,
              "group",
              details.verifiedGroup.groupOpenid,
            ).slice(0, 24);
      check(kind === scope({ conversation }), "SCOPE_MISMATCH");
      check(
        !current &&
          ![...all.values()].some(
            (c) =>
              c.conversation === conversation ||
              (scope(c) === kind && c.number === number),
          ),
        "CONTACT_CONFLICT",
      );
      db.prepare(
        "INSERT INTO contacts(alias,conversation,number,scope) VALUES(?,?,?,?)",
      ).run(alias, conversation, number, kind);
      if (imported)
        db.prepare(
          "INSERT INTO imported_groups(conversation,peer) VALUES(?,?)",
        ).run(conversation, imported.groupOpenid);
    } else {
      check(current, "CONTACT_NOT_FOUND");
      check(current.source === "local", "EDIT_ALLOWLIST_FILE");
      if (action === "unbind") {
        check(!current.canSend, "REVOKE_FIRST");
        db.prepare("DELETE FROM contacts WHERE alias=?").run(alias);
      } else {
        check(action === "allow" || action === "deny");
        db.prepare("UPDATE contacts SET canSend=? WHERE alias=?").run(
          Number(action === "allow"),
          alias,
        );
      }
    }
    const result =
      action === "unbind"
        ? { alias, removed: true }
        : summary(lookup(db, alias));
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
export function permitted(db: DB) {
  return new Map([...contacts(db)].filter(([, c]) => c.canSend));
}
