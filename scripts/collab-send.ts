#!/usr/bin/env bun
/**
 * Send one prompt through a Collab control link as a short-lived guest.
 * Stdin JSON: { "link": "https://collab.joeai.live/#.../r/<room>.<key>", "text": "..." }
 */
import { parseCollabLink, COLLAB_PROTO } from "@oh-my-pi/pi-wire";
import { importRoomKey } from "../packages/coding-agent/src/collab/crypto.ts";
import { CollabSocket } from "../packages/coding-agent/src/collab/relay-client.ts";

const input = (await Bun.stdin.json()) as { link?: unknown; text?: unknown };
const link = typeof input.link === "string" ? input.link.trim() : "";
const text = typeof input.text === "string" ? input.text.trim() : "";
if (!link || !text) {
  console.log(JSON.stringify({ ok: false, error: "link and text are required" }));
  process.exit(2);
}
const parsed = parseCollabLink(link);
if ("error" in parsed) {
  console.log(JSON.stringify({ ok: false, error: parsed.error }));
  process.exit(2);
}
if (!parsed.writeToken) {
  console.log(JSON.stringify({ ok: false, error: "view-only link cannot send prompts" }));
  process.exit(2);
}
const key = await importRoomKey(parsed.key);
const socket = new CollabSocket({ wsUrl: parsed.wsUrl, role: "guest", key });

const result = await new Promise<{ ok: boolean; error?: string }>(resolve => {
  let settled = false;
  const finish = (value: { ok: boolean; error?: string }) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve(value);
  };
  const timer = setTimeout(() => finish({ ok: false, error: "timed out joining collab room" }), 15000);
  socket.onOpen = () => {
    socket.send({
      t: "hello",
      proto: COLLAB_PROTO,
      name: "OMP Car",
      writeToken: Buffer.from(parsed.writeToken!).toString("base64url"),
      snapshot: { mode: "tail", limit: 1, maxBytes: 512 },
    });
  };
  socket.onFrame = frame => {
    if (frame.t === "welcome") {
      if (frame.readOnly) {
        finish({ ok: false, error: "host marked this guest read-only" });
        return;
      }
      const admitted = socket.send({ t: "prompt", text });
      if (!admitted) {
        finish({ ok: false, error: "host queue refused the prompt" });
        return;
      }
      setTimeout(() => finish({ ok: true }), 900);
    } else if (frame.t === "error") {
      finish({ ok: false, error: frame.message });
    }
  };
  socket.onClose = (reason, willReconnect) => {
    if (!willReconnect) finish({ ok: false, error: reason || "collab connection closed" });
  };
  socket.connect();
});
socket.close();
console.log(JSON.stringify(result));
process.exit(result.ok ? 0 : 1);
