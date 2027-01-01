import { QQBot } from "@tencent-connect/qqbot-nodejs";
if (process.env.appId !== "simulation") throw Error("test only");
globalThis.fetch = async (url, options) => {
  if (url instanceof URL && url.hostname === "gchat.qpic.cn")
    return new Response(Buffer.from("89504e470d0a1a0a", "hex"));
  if (url.endsWith("/getAppAccessToken"))
    return Response.json({ access_token: "mock" });
  const body = JSON.parse(options.body);
  if (
    url.endsWith("/groups/fake-group/messages") &&
    body.msg_id === "1" &&
    body.content === "测试"
  )
    return Response.json({ id: "group-reply" });
  throw Error("unexpected request");
};
QQBot.prototype.start = async function () {
  this.setConnectionState("connected");
  for (const [messageId, rawEventType] of [
    "GROUP_MESSAGE_CREATE",
    "GROUP_AT_MESSAGE_CREATE",
    "C2C_MESSAGE_CREATE",
  ].entries()) {
    const kind = messageId === 2 ? "c2c" : "group";
    await this.handleInboundMessage({
      kind,
      rawEventType,
      groupOpenid: kind === "group" ? "fake-group" : undefined,
      author: { id: "fake-user" },
      senderId: "fake-user",
      messageId: String(messageId),
      content: "你好\n第二行",
      attachments:
        kind === "group"
          ? [
              {
                content_type: "image/png",
                url: "https://gchat.qpic.cn/" + messageId,
              },
              { content_type: "image/png", url: "https://example.org/invalid" },
            ]
          : [],
      timestamp: new Date().toISOString(),
      raw: {},
    });
  }
  await new Promise((resolve) => {
    this.stop = resolve;
    setTimeout(resolve, 20000).unref();
  });
};
