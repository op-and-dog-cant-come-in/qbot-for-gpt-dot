import {
  mkdir,
  writeFile,
  rename,
  rm,
  readdir,
  stat,
  readFile,
} from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  check,
  Failure,
  event,
  hash,
  home,
  type DB,
  type view,
} from "./store.ts";
import type { InboundMessage } from "@tencent-connect/qqbot-nodejs";

const limit = 10 * 1024 * 1024;
const hosts = new Set([
  "multimedia.nt.qq.com.cn",
  "multimedia.nt.qq.com",
  "gchat.qpic.cn",
  "c2cpicdw.qpic.cn",
]);
const formats = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
]);
function imageType(data: Buffer) {
  const starts = (hex: string) =>
    data.subarray(0, hex.length / 2).equals(Buffer.from(hex, "hex"));
  if (starts("89504e470d0a1a0a")) return "image/png";
  if (starts("ffd8ff")) return "image/jpeg";
  if (starts("474946383761") || starts("474946383961")) return "image/gif";
  if (starts("52494646") && data.toString("ascii", 8, 12) === "WEBP")
    return "image/webp";
  return null;
}

async function fetchImage(url: URL, http: typeof fetch) {
  const controller = new AbortController();
  try {
    const res = await http(url, {
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]),
    });
    check(res.ok && res.body, "ATTACHMENT_UNAVAILABLE");
    check(
      Number(res.headers.get("content-length") ?? 0) <= limit,
      "IMAGE_TOO_LARGE",
    );
    const parts: Buffer[] = [];
    let size = 0;
    for await (const part of res.body) {
      size += part.byteLength;
      check(size <= limit, "IMAGE_TOO_LARGE");
      parts.push(Buffer.from(part));
    }
    return Buffer.concat(parts);
  } catch (e) {
    if (e instanceof Failure) throw e;
    throw new Failure("ATTACHMENT_UNAVAILABLE");
  } finally {
    controller.abort();
  }
}

async function prepareCache(root: string) {
  const dir = join(root, "attachments");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const name of await readdir(dir)) {
    if (!/^[0-9a-f]{64}\.(png|jpg|webp|gif)$/.test(name)) continue;
    const file = join(dir, name);
    const info = await stat(file).catch(() => null);
    if (info && info.mtimeMs < Date.now() - 86400000)
      await rm(file, { force: true }).catch(() => {});
  }
  return dir;
}

async function loadImage(
  msg: InboundMessage,
  eventId: string,
  index: number,
  http: typeof fetch,
  cache: () => Promise<string>,
) {
  const a = msg.attachments?.[index];
  check(a, "ATTACHMENT_NOT_FOUND");
  const type = a.content_type?.toLowerCase();
  const ext = formats.get(type);
  check(ext, "UNSUPPORTED_ATTACHMENT");
  check(a.size == null || a.size <= limit, "IMAGE_TOO_LARGE");
  const url = URL.parse(a.url);
  check(
    url &&
      url.protocol === "https:" &&
      hosts.has(url.hostname) &&
      !url.port &&
      !url.username &&
      !url.password,
    "UNTRUSTED_ATTACHMENT_HOST",
  );
  const dir = await cache();
  const path = join(dir, hash(eventId, String(index), a.url) + "." + ext);
  const result = { eventId, index, type, path };
  const cached = await stat(path).catch(() => null);
  if (
    cached &&
    cached.size <= limit &&
    imageType(await readFile(path)) === type
  )
    return { ...result, size: cached.size, cached: true };
  const data = await fetchImage(url, http);
  check(imageType(data) === type, "INVALID_IMAGE");
  const tmp = join(dir, randomUUID() + ".part");
  try {
    await writeFile(tmp, data, { flag: "wx", mode: 0o600 });
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
  return { ...result, size: data.length, cached: false };
}

export async function download(
  db: DB,
  eventId: string,
  index: number,
  http = fetch,
  root = home,
) {
  const msg: InboundMessage = JSON.parse(String(event(db, eventId).payload));
  return loadImage(msg, eventId, index, http, () => prepareCache(root));
}

export async function inspectImages(
  row: ReturnType<typeof event>,
  attachments: ReturnType<typeof view>["attachments"],
  http = fetch,
  root = home,
) {
  const msg: InboundMessage = JSON.parse(String(row.payload));
  let directory: Promise<string> | undefined;
  const cache = () => (directory ??= prepareCache(root));
  let remaining = 4;
  return Promise.all(
    attachments.map(async (a) => {
      if (typeof a.type !== "string" || !formats.has(a.type.toLowerCase()))
        return a;
      if (remaining-- <= 0) return { ...a, error: "AUTO_DOWNLOAD_LIMIT" };
      try {
        const { path, cached } = await loadImage(
          msg,
          String(row.eventId),
          a.index,
          http,
          cache,
        );
        return { ...a, path, cached };
      } catch (e) {
        return {
          ...a,
          error: e instanceof Failure ? e.message : "ATTACHMENT_UNAVAILABLE",
        };
      }
    }),
  );
}
