import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { event, openStore, receive, view } from "../src/store.ts";
import { download, inspectImages } from "../src/attachment.ts";
import type { InboundMessage } from "@tencent-connect/qqbot-nodejs";

test("attachment selection, local cache and pending state", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "qbot-"));
  const db = openStore("mock", true);
  t.after(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  const png = Buffer.from("89504e470d0a1a0a00000000", "hex");
  const a = {
    url: "https://multimedia.nt.qq.com.cn/file?token=private",
    filename: "../../x.exe",
    content_type: "image/png",
    size: png.length,
  };
  const id = receive(db, "mock", {
    kind: "c2c",
    messageId: "1",
    author: { id: "test" },
    content: "",
    rawEventType: "C2C_MESSAGE_CREATE",
    attachments: [
      { ...a, url: "https://multimedia.nt.qq.com.cn.example.com/file" },
      a,
      { ...a, size: 20000000 },
      { ...a, content_type: "text/html" },
    ],
  } as InboundMessage)!;
  let count = 0;
  const http: typeof fetch = async (_, opts) => {
    count++;
    assert.equal(opts?.redirect, "error");
    assert.equal(opts?.headers, undefined);
    return new Response(png);
  };
  const get = (i: number) => download(db, id, i, http, root);
  await assert.rejects(get(0), /UNTRUSTED_ATTACHMENT_HOST/);
  await assert.rejects(get(2), /IMAGE_TOO_LARGE/);
  await assert.rejects(get(3), /UNSUPPORTED_ATTACHMENT/);
  await assert.rejects(get(4), /ATTACHMENT_NOT_FOUND/);
  assert.equal(count, 0);
  await assert.rejects(
    download(db, id, 1, async () => new Response("html"), root),
    /INVALID_IMAGE/,
  );
  await assert.rejects(
    download(
      db,
      id,
      1,
      async () =>
        new Response("a", { headers: { "content-length": "99999999" } }),
      root,
    ),
    /IMAGE_TOO_LARGE/,
  );
  const result = await get(1);
  assert.equal(dirname(result.path), join(root, "attachments"));
  assert.deepEqual(await readFile(result.path), png);
  assert.equal((await get(1)).cached, true);
  assert.equal(count, 1);
  const item = view(event(db, id));
  assert.equal(item.state, "pending");
  assert.equal(item.attachments[1].index, 1);
  assert.doesNotMatch(JSON.stringify([item, result]), /token=private/);

  const multi = receive(db, "mock", {
    kind: "c2c",
    messageId: "2",
    author: { id: "test" },
    content: "",
    rawEventType: "C2C_MESSAGE_CREATE",
    attachments: [{ ...a, content_type: "text/plain" }, a, a, a, a, a],
  } as InboundMessage)!;
  const row = event(db, multi);
  const attachments = view(row).attachments;
  let requests = 0;
  const images = await inspectImages(
    row,
    attachments,
    async () => {
      if (++requests === 2) throw Error("token=private");
      return new Response(png);
    },
    root,
  );
  assert.equal(requests, 4);
  assert.deepEqual(images[0], attachments[0]);
  assert.deepEqual(images[2], {
    ...attachments[2],
    error: "ATTACHMENT_UNAVAILABLE",
  });
  assert.deepEqual(images[5], {
    ...attachments[5],
    error: "AUTO_DOWNLOAD_LIMIT",
  });
  assert.doesNotMatch(JSON.stringify(images), /token=private/);
  assert.equal((await download(db, multi, 4, http, root)).cached, true);
  assert.equal((await download(db, multi, 5, http, root)).cached, false);
});
