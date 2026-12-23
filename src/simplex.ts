import { setTimeout as delay } from "node:timers/promises";
import type { Schedule } from "./schedule.ts";

type IncomingPacket = {
  corrId?: string | null;
  resp?: {
    type?: string;
    user?: { userId?: number };
    chatItems?: unknown;
  };
};

function extractIncoming(packet: IncomingPacket, user: number, owner: number) {
  const { corrId, resp } = packet;
  if (
    corrId != null ||
    resp?.type !== "newChatItems" ||
    resp.user?.userId !== user ||
    !Array.isArray(resp.chatItems)
  )
    return [];
  const messages: string[] = [];
  for (const item of resp.chatItems) {
    const { chatInfo, chatItem } = item ?? {};
    const content = chatItem?.content;
    if (
      chatInfo?.type === "direct" &&
      chatInfo.contact?.contactId === owner &&
      content?.type === "rcvMsgContent" &&
      content.msgContent?.type === "text" &&
      typeof content.msgContent.text === "string"
    )
      messages.push(content.msgContent.text);
  }
  return messages;
}

export function incoming(raw: string, user: number, owner: number) {
  const packet = JSON.parse(raw);
  if (!packet || typeof packet !== "object") return [];
  return extractIncoming(packet as IncomingPacket, user, owner);
}

export function chunkText(text: string, max = 3000) {
  const clean = text.toWellFormed();
  if (!clean) return [];
  if (clean.length <= max) return [clean];
  const out: string[] = [];
  for (let i = 0; i < clean.length;) {
    let end = Math.min(i + max, clean.length);
    if (
      end < clean.length &&
      clean.charCodeAt(end - 1) >= 0xd800 &&
      clean.charCodeAt(end - 1) <= 0xdbff
    )
      end--;
    out.push(clean.slice(i, end));
    i = end;
  }
  return out;
}

function send(ws: WebSocket, owner: number, text: string) {
  const corrId = crypto.randomUUID();
  const body = [
    { msgContent: { type: "text", text: text.toWellFormed() }, mentions: {} },
  ];
  ws.send(
    JSON.stringify({
      corrId,
      cmd: "/_send @" + owner + " json " + JSON.stringify(body),
    }),
  );
  return corrId;
}

export function delivery(
  ws: WebSocket,
  owner: number,
  store: Pick<Schedule, "message" | "reserve" | "settle">,
) {
  let pending:
    | { id: number; attempt: number; corrId: string; expires: number }
    | undefined;
  return {
    flush(now = Date.now()) {
      if (ws.readyState !== 1 || (pending && now < pending.expires)) return;
      pending = undefined;
      const item = store.message(now);
      if (!item || !store.reserve(item.id, item.attempts, now)) return;
      const attempt = item.attempts + 1;
      try {
        pending = {
          id: item.id,
          attempt,
          corrId: send(ws, owner, item.text),
          expires: now + 30000,
        };
      } catch {
        store.settle(item.id, attempt, "send_error");
      }
    },
    response(
      packet: { corrId?: string | null; resp?: { type?: string } },
      now = Date.now(),
    ) {
      if (
        !pending ||
        !packet.corrId ||
        pending.corrId !== packet.corrId ||
        now >= pending.expires
      )
        return;
      store.settle(
        pending.id,
        pending.attempt,
        packet.resp?.type === "newChatItems" ? "accepted" : "rejected",
      );
      pending = undefined;
    },
  };
}

export async function serve(
  user: number,
  owner: number,
  handle: (s: string) => Promise<string>,
  signal: AbortSignal,
  store: Schedule,
) {
  if (![owner, user].every((n) => Number.isSafeInteger(n) && n > 0))
    throw Error("Configure user and owner IDs first");
  while (!signal.aborted) {
    const ws = new WebSocket("ws://127.0.0.1:5225");
    const out = delivery(ws, owner, store);
    const safeFlush = () => {
      try {
        out.flush();
      } catch (error) {
        console.error(error);
      }
    };
    const interval = setInterval(safeFlush, 1000);
    const stop = () => ws.close();
    signal.addEventListener("abort", stop);
    let queue = Promise.resolve();
    ws.onopen = safeFlush;
    ws.onerror = () => console.error("SimpleX connection error");
    ws.onmessage = (e) => {
      // A slow interactive model turn must not block delivery acknowledgements.
      let packet: IncomingPacket;
      try {
        const parsed = JSON.parse(String(e.data));
        if (!parsed || typeof parsed !== "object") return;
        packet = parsed as IncomingPacket;
      } catch {
        return;
      }
      if (packet.corrId != null) {
        out.response(packet);
        if (packet.resp?.type !== "newChatItems")
          console.error("SimpleX send failed");
        return;
      }
      const lines = extractIncoming(packet, user, owner);
      if (!lines.length) return;
      queue = queue
        .then(async () => {
          for (const line of lines) {
            const text = await handle(line);
            if (!text || ws.readyState !== 1) continue;
            for (const part of chunkText(text)) {
              if (ws.readyState !== 1) break;
              send(ws, owner, part);
            }
          }
        })
        .catch(console.error);
    };
    await new Promise((resolve) => (ws.onclose = resolve));
    clearInterval(interval);
    signal.removeEventListener("abort", stop);
    await queue;
    if (!signal.aborted)
      await delay(3000, undefined, { signal }).catch(() => {});
  }
}
