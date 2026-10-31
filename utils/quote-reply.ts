import type { MessageEvent } from "mioku";

/** 裸命令（不带 . / # 前缀） */
const BARE_COMMAND_RE = /^[^./#]/;

export function isBareQuoteReply(event: MessageEvent): boolean {
  if (event.message_type !== "private") return false;
  if (!event.quote_id) return false;
  return BARE_COMMAND_RE.test(String(event.message?.text?.() ?? "").trim());
}
