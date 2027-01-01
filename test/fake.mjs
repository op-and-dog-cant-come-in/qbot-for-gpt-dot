import { QQBot } from "@tencent-connect/qqbot-nodejs";
if (process.env.appId !== "simulation") throw Error("test only");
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
      timestamp: new Date().toISOString(),
      raw: {},
    });
  }
  await new Promise((resolve) => {
    this.stop = resolve;
    setTimeout(resolve, 20000).unref();
  });
};
