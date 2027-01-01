import { setTimeout as sleep } from "node:timers/promises";
import { check, Failure } from "./store.ts";
import type { dotReader, Snapshot } from "./dot-reader.ts";

const empty = (value: string) =>
  ["", "发送消息", "Send a message"].includes(value);

// Never repeat an action once it may have reached the editor.
export async function dot(
  reader: ReturnType<typeof dotReader>,
  text?: string,
  stillPending: () => boolean = () => true,
  mark?: (stage: "writing" | "confirming") => void,
) {
  const signal = AbortSignal.timeout(25000);
  let stage: "prepare" | "writing" | "invoking" = "prepare";
  try {
    const target = await reader.probe(signal);
    check(
      empty(target.text.replace(/\r?\n$/, "")) && !target.buttons.length,
      "WINAPP_DRAFT",
    );
    if (text === undefined) return { ready: true, minimized: target.minimized };
    check(text && stillPending(), "NOT_PENDING");
    mark?.("writing");
    stage = "writing";
    await reader.act(signal, "write", target, text);
    const sameEditor = (s: Snapshot) =>
      s.cached &&
      s.window === target.window &&
      s.identity === target.identity &&
      s.edit === target.edit;
    const after = await reader.probe(signal);
    check(
      sameEditor(after) &&
        after.text.replace(/\r?\n$/, "") === text &&
        after.buttons.length === 1 &&
        stillPending(),
      "WINAPP_CHANGED",
    );
    stage = "invoking";
    await reader.act(signal, "invoke", target, text);
    mark?.("confirming");
    const confirm = AbortSignal.timeout(15000);
    for (let i = 1; i <= 3 && !confirm.aborted; i++) {
      await sleep(250 * i);
      try {
        const receipt = await reader.probe(confirm);
        if (!sameEditor(receipt)) break;
        if (
          !receipt.buttons.length &&
          empty(receipt.text.replace(/\r?\n$/, ""))
        )
          return { submitted: true };
      } catch (e) {
        if (!(e instanceof Failure && e.message === "WINAPP_NO_EDITOR")) break;
      }
    }
    throw new Failure("WINAPP_UNKNOWN");
  } catch (e) {
    reader.close();
    if (stage === "invoking") throw new Failure("WINAPP_UNKNOWN");
    if (stage === "writing") throw new Failure("WINAPP_CHECK_DRAFT");
    throw e;
  }
}
