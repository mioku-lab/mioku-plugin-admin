import type { Bot, MiokuContext, RouteEvent } from "mioku";
import type { VerifyConfig } from "./config";
import type { PendingVerify } from "./types";

type ReactionEvent = RouteEvent<"notice.group.reaction">;

export async function sendReactionPrompt(
  ctx: MiokuContext,
  cfg: VerifyConfig,
  p: PendingVerify,
): Promise<void> {
  const bot = p.bot;
  if (!bot) return;
  let messageId: string | number | undefined;
  try {
    const res = await bot.sendMessage({ type: "group", group_id: p.groupId }, [
      ctx.segment.at(String(p.userId)),
      ctx.segment.text(` ${cfg.reactionPrompt}`),
    ]);
    messageId = res?.message_id;
  } catch (err) {
    ctx.logger.warn(`admin verify 发送回应提示失败: ${err}`);
    return;
  }
  if (messageId == null || messageId === "") return;
  p.promptMessageId = messageId;
  await addReaction(bot, String(messageId), cfg.reactionEmojiId, ctx);
}

/** 表态能力按平台探测:icqq/milky 有 setReaction,onebotv11 走原生 action */
export async function addReaction(
  bot: Bot,
  messageId: string,
  emojiId: string,
  ctx: { logger: { warn(message: string): void } },
): Promise<boolean> {
  const extended = bot as unknown as {
    setReaction?: (
      messageId: string,
      emojiId: string,
      set: boolean,
    ) => Promise<unknown>;
  };
  if (typeof extended.setReaction === "function") {
    try {
      await extended.setReaction(messageId, emojiId, true);
      return true;
    } catch (err) {
      ctx.logger.warn(`admin verify 添加表态失败: ${err}`);
      return false;
    }
  }
  if (bot.adapter === "onebotv11") {
    try {
      await bot.sendApi("set_msg_emoji_like", {
        message_id: messageId,
        emoji_id: emojiId,
        set: true,
      });
      return true;
    } catch (err) {
      ctx.logger.warn(`admin verify 添加表态失败: ${err}`);
      return false;
    }
  }
  ctx.logger.warn(`admin verify 当前平台(${bot.adapter})不支持消息表态`);
  return false;
}

/** icqq GroupReactionEvent 的 seq 提取（cqhttp message_id 为 base64，seq 在第 9-12 字节，与 icqq parseGroupMessageId 同布局） */
function seqOfIcqqMessageId(messageId: string | number): number {
  try {
    const buf = Buffer.from(String(messageId), "base64");
    return buf.length >= 12 ? buf.readUInt32BE(8) : 0;
  } catch {
    return 0;
  }
}

function pickId(value: unknown): string {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

/** icqq:seq 定位被回应的消息,id 为表情,set 区分添加/取消 */
export function isIcqqReactionPass(
  p: PendingVerify,
  event: ReactionEvent,
): boolean {
  const raw = (event.raw ?? {}) as {
    seq?: unknown;
    id?: unknown;
    set?: unknown;
  };
  if (raw.set === false) return false;
  const seq = seqOfIcqqMessageId(String(p.promptMessageId ?? ""));
  return (
    seq > 0 &&
    Number(raw.seq) === seq &&
    pickId(raw.id) === String(p.reactionEmojiId || "")
  );
}

export function isOneBotReactionPass(
  p: PendingVerify,
  event: ReactionEvent,
): boolean {
  const raw = (event.raw ?? {}) as {
    message_id?: unknown;
    likes?: unknown;
    action_type?: unknown;
  };
  const action = pickId(raw.action_type);
  if (action === "remove" || action === "unset") return false;
  if (!p.promptMessageId) return false;
  if (pickId(raw.message_id) !== String(p.promptMessageId)) return false;
  if (!Array.isArray(raw.likes)) return false;
  const emojiId = String(p.reactionEmojiId || "");
  return raw.likes.some((item) => {
    if (!item || typeof item !== "object") return false;
    return pickId((item as { emoji_id?: unknown }).emoji_id) === emojiId;
  });
}

export function isMilkyReactionPass(
  p: PendingVerify,
  event: ReactionEvent,
): boolean {
  const record = event as unknown as {
    face_id?: unknown;
    message_id?: unknown;
    action_type?: unknown;
  };
  const action = pickId(record.action_type);
  if (action === "remove" || action === "unset") return false;
  if (!p.promptMessageId) return false;
  return (
    pickId(record.message_id) === String(p.promptMessageId) &&
    pickId(record.face_id) === String(p.reactionEmojiId || "")
  );
}
