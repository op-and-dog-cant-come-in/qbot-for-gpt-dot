import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { check, Failure } from "./store.ts";
import type { WinappResult } from "@microsoft/winappcli";
import type { dotReader, Snapshot } from "./dot-reader.ts";

type UI = Pick<
  typeof import("@microsoft/winappcli"),
  "uiListWindows" | "uiSearch" | "uiGetValue" | "uiSetValue" | "uiInvoke"
>;
type Item = {
  name: string;
  type: string;
  selector: string;
  isEnabled: boolean;
  isOffscreen: boolean;
  isEditable?: boolean;
  isInvokable?: boolean;
  className?: string;
};
async function parse<T>(command: Promise<WinappResult>): Promise<T> {
  const result = await command;
  return JSON.parse(result.stdout.replace(/^\uFEFF/, ""));
}
export const probeText = "qbot 通知测试，无需回复或执行操作";
// Electron can split a single chat bubble into multiple Text controls.
export function matchesNotice(
  text: string,
  items: Pick<Item, "name" | "type">[],
) {
  const ids =
    text.match(/evt_[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/g) ?? [];
  const labels = items
    .filter((x) => x.type === "Text" && typeof x.name === "string")
    .map((x) => x.name.trim());
  return (
    labels.includes(text) ||
    (ids.length > 0 &&
      ids.every((id) => labels.some((name) => name.includes(id))))
  );
}
export async function dot(
  text?: string,
  driver?: UI,
  stillPending: () => boolean = () => true,
  mark?: (stage: "writing" | "confirming") => void,
  reader?: ReturnType<typeof dotReader>,
) {
  let wrote = false,
    invoked = false;
  try {
    check(driver || process.platform === "win32", "WINAPP_WINDOWS_ONLY");
    const ui =
      driver ?? (await import("./hidden-winapp.ts")).backgroundDriver();
    const options = {
      json: true,
      workflowId: randomUUID(),
      signal: AbortSignal.timeout(25000),
      on: "local",
    };
    async function find(type: string, window: number) {
      const result = await parse<{ matches: Item[]; hasMore: boolean }>(
        ui.uiSearch({ ...options, window, type, max: 1000 }),
      );
      check(!result.hasMore, "WINAPP_AMBIGUOUS");
      return result.matches.filter(
        (x) =>
          x.type === type &&
          x.isOffscreen === false &&
          x.isEnabled &&
          x.selector,
      );
    }
    const isDot = (docs: Item[]) =>
      docs.length === 1 && docs[0].name?.trim().toLowerCase() === "dot";
    async function discover() {
      const windows = await parse<{ processName: string; hwnd: number }[]>(
        ui.uiListWindows({ ...options, app: "ChatGPT" }),
      );
      const handles = windows
        .filter(
          (w) =>
            w.processName === "ChatGPT" &&
            Number.isSafeInteger(w.hwnd) &&
            w.hwnd > 0,
        )
        .map((w) => w.hwnd);
      check(handles.length, "WINAPP_NO_WINDOW");
      const matches = (
        await Promise.all(
          handles.map(async (hwnd) =>
            isDot(await find("Document", hwnd)) ? hwnd : null,
          ),
        )
      ).filter((x) => x !== null);
      check(matches.length, "WINAPP_NOT_DOT");
      check(matches.length === 1, "WINAPP_AMBIGUOUS");
      return matches[0];
    }
    let snapshot: Snapshot | undefined;
    if (reader) {
      try {
        snapshot = await reader.probe(options.signal);
      } catch (e) {
        // Only a broken helper can fall back. Never override a UI safety check.
        if (!(e instanceof Failure && e.message === "WINAPP_UNAVAILABLE"))
          throw e;
      }
    }
    const window = snapshot?.window ?? (await discover());
    const opts = { ...options, window };
    async function editor() {
      const [docs, edits] = await Promise.all([
        find("Document", window),
        find("Edit", window),
      ]);
      check(isDot(docs), "WINAPP_NOT_DOT");
      check(
        edits.length === 1 &&
          edits[0].isEditable &&
          ["消息", "Message"].includes(edits[0].name) &&
          edits[0].className?.split(" ").includes("ProseMirror"),
        "WINAPP_NO_EDITOR",
      );
      return edits[0].selector;
    }
    const read = async (selector: string) => {
      const { text } = await parse<{ text: string }>(
        ui.uiGetValue({ ...opts, selector, type: "Edit" }),
      );
      check(typeof text === "string", "WINAPP_NO_VALUE");
      return text.replace(/\r?\n$/, "");
    };
    const empty = (value: string) =>
      ["", "发送消息", "Send a message"].includes(value);
    const buttons = async () =>
      (await find("Button", window)).filter(
        (b) => b.isInvokable && ["发送", "Send"].includes(b.name),
      );
    const edit = snapshot?.edit ?? (await editor());
    const [value, existing] = snapshot
      ? [snapshot.text.replace(/\r?\n$/, ""), snapshot.buttons]
      : await Promise.all([read(edit), buttons()]);
    check(empty(value) && !existing.length, "WINAPP_DRAFT");
    if (text === undefined) return { ready: true };
    check(text && stillPending(), "NOT_PENDING");
    mark?.("writing");
    wrote = true;
    await ui.uiSetValue({ ...opts, selector: edit, type: "Edit", value: text });
    let selector: string;
    if (snapshot && reader) {
      const after = await reader.probe(options.signal);
      check(
        after.cached &&
          after.window === window &&
          after.identity === snapshot.identity &&
          after.edit === edit &&
          after.text.replace(/\r?\n$/, "") === text &&
          after.buttons.length === 1 &&
          stillPending(),
        "WINAPP_CHANGED",
      );
      selector = after.buttons[0];
    } else {
      const send = await buttons();
      check(send.length === 1, "WINAPP_SEND_BUTTON");
      const [current, actual] = await Promise.all([editor(), read(edit)]);
      check(
        edit === current && actual === text && stillPending(),
        "WINAPP_CHANGED",
      );
      selector = send[0].selector;
    }
    invoked = true;
    // Never invoke again. A transport error may occur after the click.
    let clicked = false;
    try {
      await ui.uiInvoke({
        ...opts,
        selector,
        type: "Button",
      });
      clicked = true;
    } catch {
      /* Only a matching receipt can resolve this. */
    }
    // Confirmation has its own budget even when discovery consumed most of the first one.
    mark?.("confirming");
    const signal = AbortSignal.timeout(15000);
    options.signal = signal;
    opts.signal = signal;
    for (let i = 0; i < 3 && !signal.aborted; i++) {
      await sleep(250 * (i + 1));
      if (i === 0 && clicked && snapshot && reader) {
        try {
          const receipt = await reader.probe(signal);
          if (
            receipt.cached &&
            receipt.window === window &&
            receipt.identity === snapshot.identity &&
            !receipt.buttons.length &&
            empty(receipt.text.replace(/\r?\n$/, ""))
          )
            return { submitted: true };
        } catch {
          // The editor may disappear while Dot starts working. Check history below.
        }
      }
      try {
        if (!isDot(await find("Document", window))) break;
        // The composer can disappear while Dot starts processing. Look for
        // the exact event notification in the same window's message history.
        const ids = text.match(/evt_[a-f0-9-]{36}/g) ?? [];
        const result = await parse<{ matches: Item[] }>(
          ui.uiSearch({
            ...opts,
            type: "Text",
            selector: ids.length > 1 ? "evt_" : (ids[0] ?? text),
            max: 500,
          }),
        );
        if (matchesNotice(text, result.matches)) return { submitted: true };
      } catch {
        /* A missing text match is a nonzero winapp exit. */
      }
      if (clicked) {
        try {
          if (empty(await read(await editor()))) return { submitted: true };
        } catch {
          /* Retry read-only checks after a temporary UIA failure. */
        }
      }
    }
    throw new Failure("WINAPP_UNKNOWN");
  } catch (e) {
    reader?.close();
    if (invoked) throw new Failure("WINAPP_UNKNOWN");
    if (wrote) throw new Failure("WINAPP_CHECK_DRAFT");
    if (e instanceof Failure) throw e;
    throw new Failure("WINAPP_UNAVAILABLE");
  }
}
