import nodemailer from "nodemailer";
import { check, Failure } from "./store.ts";

export function validateIds(eventIds: string[]) {
  check(
    eventIds.length > 0 &&
      eventIds.length <= 20 &&
      eventIds.every((id) =>
        /^evt_[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id),
      ),
    "INVALID_EVENT_ID",
  );
}
export function envelope(eventIds: string[]) {
  validateIds(eventIds);
  return JSON.stringify({
    schema: "qbot-event-v1",
    kind: "qq_request_available",
    eventIds,
    source: "local-qbot",
  });
}

export function mailStatus() {
  try {
    return gmail() ? "configured" : "disabled";
  } catch {
    return "invalid";
  }
}
export function gmail() {
  const { SMTP_USER: user, SMTP_PASS, DOT_EMAIL: to } = process.env;
  if (!user || !SMTP_PASS || !to) return;
  const pass = SMTP_PASS.replace(/\s/g, "");
  check(
    [user, to].every((s) => /^[^\s,;<>@]+@[^\s,;<>@]+$/.test(s)) &&
      pass.length === 16,
    "INVALID_MAIL_CONFIG",
  );
  const client = nodemailer.createTransport({
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    auth: { user, pass },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  return {
    async verify() {
      try {
        await client.verify();
        return { authenticated: true };
      } catch {
        throw new Failure("SMTP_VERIFY_FAILED");
      }
    },
    async notify(eventIds: string[]) {
      await client.sendMail({
        from: user,
        to,
        subject: "[QBOT-EVENT-V1] " + eventIds[0],
        text: envelope(eventIds),
      });
    },
  };
}
