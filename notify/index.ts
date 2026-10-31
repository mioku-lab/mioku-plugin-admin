import type {
  MessageEvent,
  MessageSegment,
  MiokuContext,
  NoticeEvent,
  RequestEvent,
} from "mioku";
import {botConfig} from "mioku";
import type { AdminConfig } from "../config";
import { formatDuration, getAvatarUrl, getGroupAvatarUrl } from "../config";

interface NotifyPayload {
  avatarUrl?: string;
  lines: string[];
  rawSegments?: MessageSegment[];
}

interface PendingFriendRequest {
  selfId: string;
  userId: string;
  flag: string;
  createdAt: number;
  approve: () => Promise<void>;
  reject: (reason?: string) => Promise<void>;
}

interface PendingGroupInvite {
  selfId: string;
  groupId: string;
  userId: string;
  flag: string;
  subType: string;
  createdAt: number;
  approve: () => Promise<void>;
  reject: (reason?: string) => Promise<void>;
}

const PENDING_TTL_MS = 24 * 60 * 60 * 1000;
const PENDING_MAX_SIZE = 200;
const EVENT_DEDUP_TTL_MS = 10 * 1000;

function normalizeErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/** 获取应该通知的主人列表 */
function getNotifyOwners(config: AdminConfig): string[] {
  if (config.notifyTarget.length > 0) return config.notifyTarget;
  const owners = Array.isArray(botConfig?.owners) ? botConfig.owners : [];
  return owners
    .map((v: unknown) => String(v ?? "").trim())
    .filter((id: string) => id.length > 0);
}

/** 注册所有事件通知处理器 */
export function registerNotificationHandlers(
  ctx: MiokuContext,
  getConfig: () => AdminConfig,
) {
  const pendingFriendRequests: PendingFriendRequest[] = [];
  const pendingGroupInvites: PendingGroupInvite[] = [];
  const recentEventKeys = new Map<string, number>();

  function owners(): string[] {
    return getNotifyOwners(getConfig());
  }

  function prunePendingRequests() {
    const now = Date.now();
    const isAlive = (createdAt: number) => now - createdAt <= PENDING_TTL_MS;

    for (let i = pendingFriendRequests.length - 1; i >= 0; i--) {
      if (!isAlive(pendingFriendRequests[i].createdAt)) {
        pendingFriendRequests.splice(i, 1);
      }
    }
    for (let i = pendingGroupInvites.length - 1; i >= 0; i--) {
      if (!isAlive(pendingGroupInvites[i].createdAt)) {
        pendingGroupInvites.splice(i, 1);
      }
    }

    if (pendingFriendRequests.length > PENDING_MAX_SIZE) {
      pendingFriendRequests.splice(
        0,
        pendingFriendRequests.length - PENDING_MAX_SIZE,
      );
    }
    if (pendingGroupInvites.length > PENDING_MAX_SIZE) {
      pendingGroupInvites.splice(
        0,
        pendingGroupInvites.length - PENDING_MAX_SIZE,
      );
    }

    for (const [key, ts] of recentEventKeys.entries()) {
      if (now - ts > EVENT_DEDUP_TTL_MS) {
        recentEventKeys.delete(key);
      }
    }
  }

  function markEventOnce(key: string): boolean {
    prunePendingRequests();
    if (recentEventKeys.has(key)) {
      return false;
    }
    recentEventKeys.set(key, Date.now());
    return true;
  }

  function buildNotifyMessage(payload: NotifyPayload): MessageSegment[] {
    const message: MessageSegment[] = [];
    if (payload.avatarUrl) {
      message.push(ctx.segment.image(payload.avatarUrl));
    }
    const text = payload.lines
      .map((line) => String(line || "").trim())
      .filter(Boolean)
      .join("\n");
    if (text) {
      message.push(ctx.segment.text(text));
    }
    if (Array.isArray(payload.rawSegments) && payload.rawSegments.length > 0) {
      message.push(...payload.rawSegments);
    }
    return message.length > 0 ? message : [ctx.segment.text("")];
  }

  function normalizeIncomingSegments(segments: readonly MessageSegment[]): MessageSegment[] {
    if (!Array.isArray(segments)) return [];
    return segments
      .map((seg) => {
        const data = seg.data as Record<string, unknown>;
        switch (seg.type) {
          case "text": {
            const text = String(data.text ?? "").trim();
            return text ? ctx.segment.text(text) : null;
          }
          case "image": {
            const source = String(data.url ?? data.file ?? "").trim();
            return source ? ctx.segment.image(source) : null;
          }
          case "record": {
            const source = String(data.file ?? data.url ?? "").trim();
            return source ? ctx.segment.raw("record", { file: source }) : null;
          }
          case "video": {
            const source = String(data.file ?? data.url ?? "").trim();
            return source ? ctx.segment.raw("video", { file: source }) : null;
          }
          case "file": {
            const source = String(data.file ?? data.url ?? "").trim();
            return source ? ctx.segment.raw("file", { file: source }) : null;
          }
          case "at": {
            const target = String(data.qq ?? data.target ?? "");
            return target ? ctx.segment.at(target) : null;
          }
          case "face": {
            const id = data.id;
            return id == null ? null : ctx.segment.raw("face", { id: String(id) });
          }
          case "reply": {
            const id = data.message_id ?? data.id;
            return id == null ? null : ctx.segment.reply(String(id));
          }
          case "forward": {
            const id = data.id;
            return id == null ? null : ctx.segment.raw("forward", { id: String(id) });
          }
          case "json": {
            return ctx.segment.raw("json", data);
          }
          default:
            return seg;
        }
      })
      .filter((seg): seg is MessageSegment => seg !== null);
  }

  function isOwnerPrivateMessage(event: MessageEvent): boolean {
    if (ctx.isMaster?.(event)) {
      return true;
    }
    const userId = String(event.user_id ?? "").trim();
    if (!userId) {
      return false;
    }
    return owners().includes(userId);
  }

  async function sendNotify(bot: import("mioku").Bot | undefined, payload: NotifyPayload) {
    if (!bot) return;
    for (const ownerId of owners()) {
      try {
        await bot.sendMessage({ type: "private", user_id: ownerId}, buildNotifyMessage(payload));
      } catch (err) {
        ctx.logger.error(`admin notify owner ${ownerId} failed: ${err}`);
      }
    }
  }

  function pushPendingFriendRequest(event: RequestEvent) {
    const selfId = String(event.self_id ?? "").trim();
    const userId = String(event.user_id ?? "").trim();
    const flag = String(event.flag || "").trim();
    if (!selfId || !userId || !flag) return;
    pendingFriendRequests.push({
      selfId,
      userId,
      flag,
      createdAt: Date.now(),
      approve: () => event.approve(),
      reject: (reason?: string) => event.reject(reason),
    });
    prunePendingRequests();
  }

  function pushPendingGroupInvite(event: RequestEvent) {
    const selfId = String(event.self_id ?? "").trim();
    const groupId = String(event.group_id ?? "").trim();
    const userId = String(event.user_id ?? "").trim();
    const flag = String(event.flag || "").trim();
    const subType = String(event.sub_type || "invite").trim() || "invite";
    if (!selfId || !groupId || !userId || !flag) return;
    pendingGroupInvites.push({
      selfId,
      groupId,
      userId,
      flag,
      subType,
      createdAt: Date.now(),
      approve: () => event.approve(),
      reject: (reason?: string) => event.reject(reason),
    });
    prunePendingRequests();
  }

  function shiftLatestFriendRequest(
    selfId: string,
    userId: string,
  ): PendingFriendRequest | undefined {
    prunePendingRequests();
    for (let i = pendingFriendRequests.length - 1; i >= 0; i--) {
      const item = pendingFriendRequests[i];
      if (item.selfId === selfId && item.userId === userId) {
        pendingFriendRequests.splice(i, 1);
        return item;
      }
    }
    return undefined;
  }

  function shiftLatestGroupInvite(
    selfId: string,
    groupId: string,
    userId?: string,
  ): PendingGroupInvite | undefined {
    prunePendingRequests();
    for (let i = pendingGroupInvites.length - 1; i >= 0; i--) {
      const item = pendingGroupInvites[i];
      if (item.selfId !== selfId || item.groupId !== groupId) continue;
      if (userId && item.userId !== userId) continue;
      pendingGroupInvites.splice(i, 1);
      return item;
    }
    return undefined;
  }

  function extractTextFromSegments(segments: readonly MessageSegment[]): string {
    if (!Array.isArray(segments)) return "";
    return segments
      .map((seg) => {
        if (seg.type !== "text") return "";
        return String((seg.data as Record<string, unknown>).text ?? "");
      })
      .join("")
      .trim();
  }

  async function resolveQuotedText(event: MessageEvent): Promise<string> {
    if (!event.quote_id) return "";
    try {
      const quoted = await event.bot.getMessage(event.quote_id);
      return extractTextFromSegments(quoted?.message || []);
    } catch {
      return "";
    }
  }

  function parseQuotedApprovalTarget(
    quotedText: string,
  ):
    | { type: "friend_message"; userId: string }
    | { type: "friend_request"; userId: string }
    | { type: "group_invite"; groupId: string; userId?: string }
    | { type: "group_ban"; groupId: string }
    | null {
    const text = String(quotedText || "");
    if (!text) return null;

    // 文本里的 id 可能是 QQ 号,也可能是 openid
    const ID_PATTERN = "([A-Za-z0-9_-]{4,64})";

    if (text.includes("[好友消息]")) {
      const userIdMatch =
        text.match(new RegExp(`好友(?:QQ|ID)[：:]\\s*${ID_PATTERN}`)) ||
        text.match(new RegExp(`(?:QQ|ID)[：:]\\s*${ID_PATTERN}`));
      const userId = String(userIdMatch?.[1] ?? "").trim();
      return userId ? { type: "friend_message", userId } : null;
    }

    if (text.includes("[好友申请]")) {
      const userIdMatch =
        text.match(new RegExp(`好友(?:QQ|ID)[：:]\\s*${ID_PATTERN}`)) ||
        text.match(new RegExp(`(?:QQ|ID)[：:]\\s*${ID_PATTERN}`)) ||
        text.match(new RegExp(`\\[好友申请\\]\\s*${ID_PATTERN}`));
      const userId = String(userIdMatch?.[1] ?? "").trim();
      return userId ? { type: "friend_request", userId } : null;
    }

    if (text.includes("[群邀请]")) {
      const groupIdMatch =
        text.match(new RegExp(`群号[：:]\\s*${ID_PATTERN}`)) ||
        text.match(new RegExp(`\\[群邀请\\][^A-Za-z0-9_-]*${ID_PATTERN}`));
      const inviterIdMatch = text.match(
        new RegExp(`邀请人(?:QQ|ID)[：:]\\s*${ID_PATTERN}`),
      );
      const groupId = String(groupIdMatch?.[1] ?? "").trim();
      const userId = String(inviterIdMatch?.[1] ?? "").trim();
      if (!groupId) return null;
      return userId
        ? { type: "group_invite", groupId, userId }
        : { type: "group_invite", groupId };
    }

    if (text.includes("[Bot被禁言]")) {
      const groupIdMatch = text.match(new RegExp(`群号[：:]\\s*${ID_PATTERN}`));
      const groupId = String(groupIdMatch?.[1] ?? "").trim();
      return groupId ? { type: "group_ban", groupId } : null;
    }

    return null;
  }

  function extractReplyPayloadSegments(event: MessageEvent): MessageSegment[] {
    return normalizeIncomingSegments(event?.message || []).filter((seg) => {
      return seg.type !== "reply";
    });
  }

  function isApproveText(text: string): boolean {
    const normalized = String(text || "").trim();
    return normalized === "通过" || normalized === "同意";
  }

  function isRejectText(text: string): boolean {
    const normalized = String(text || "").trim();
    return normalized === "拒绝" || normalized === "驳回";
  }

  async function notifyGroupInvite(
    event: RequestEvent,
  ): Promise<void> {
    if (!getConfig().notifyGroupInvite) return;

    const selfId = String(event.self_id ?? "").trim();
    const groupId = String(event.group_id ?? "").trim();
    const userId = String(event.user_id ?? "").trim();
    const flag = String(event.flag || "").trim();
    if (!selfId || !groupId || !userId || !flag) return;

    const eventKey = `group-invite:${selfId}:${groupId}:${userId}:${flag}`;
    if (!markEventOnce(eventKey)) return;

    pushPendingGroupInvite(event);

    const comment = event.comment || "无";
    await sendNotify(event.bot, {
      avatarUrl: getGroupAvatarUrl(groupId),
      lines: [
        "[群邀请]",
        `群号：${groupId}`,
        `邀请人QQ：${userId}`,  // 可能是 openid,保留原值便于引用回复
        `验证消息：${comment}`,
        "备注：引用该消息回复「同意」或「拒绝」",
      ],
    });
  }

  async function notifyGroupBan(event: NoticeEvent): Promise<void> {
    const selfId = String(event.self_id ?? "").trim();
    const groupId = String(event.group_id ?? "").trim();
    const userId = String(event.user_id ?? "").trim();
    const rawBan = event.raw as { action_type?: string; duration?: number } | undefined;
    const duration = Number(rawBan?.duration || 0);
    if (!selfId || !groupId) return;
    if (userId !== selfId) return;

    const operatorId = String(event.operator_id ?? "").trim();
    const isUnban = rawBan?.action_type === "lift_ban";
    if (isUnban) {
      if (!getConfig().notifyGroupUnban) return;
    } else if (!getConfig().notifyGroupBan) {
      return;
    }

    const eventKey = `group-ban:${selfId}:${groupId}:${operatorId}:${duration}:${rawBan?.action_type}:${Number(event.time || 0)}`;
    if (!markEventOnce(eventKey)) return;

    await sendNotify(event.bot, {
      avatarUrl: getGroupAvatarUrl(groupId),
      lines: [
        isUnban ? "[Bot被解除禁言]" : "[Bot被禁言]",
        `群号：${groupId}`,
        `操作人QQ：${operatorId}`,
        isUnban ? "" : `禁言时长：${formatDuration(duration)}`,
        isUnban ? "" : "引用该消息回复「退群」可退出该群",
      ],
    });
  }

  async function notifyGroupKick(
    event: NoticeEvent,
  ): Promise<void> {
    if (!getConfig().notifyGroupKick) return;

    const selfId = String(event.self_id ?? "").trim();
    const groupId = String(event.group_id ?? "").trim();
    const userId = String(event.user_id ?? "").trim();
    const rawKick = event.raw as { action_type?: string } | undefined;
    const leaveType = String(rawKick?.action_type || "").trim();
    if (!selfId || !groupId) return;
    if (userId !== selfId) return;
    if (leaveType !== "kick" && leaveType !== "kick_me") return;

    const operatorId = String(event.operator_id ?? "").trim();
    const eventKey = `group-kick:${selfId}:${groupId}:${operatorId}:${leaveType}:${Number(event.time || 0)}`;
    if (!markEventOnce(eventKey)) return;

    await sendNotify(event.bot, {
      avatarUrl: operatorId ? getAvatarUrl(operatorId) : getGroupAvatarUrl(groupId),
      lines: ["[Bot被踢]", `群号：${groupId}`, `操作者QQ：${operatorId}`],
    });
  }

  // 好友私聊消息通知
  ctx.handle("message.private", async (event) => {
    if (!getConfig().notifyFriendMsg) return;
    if (event.user_id === event.self_id) return;
    if (isOwnerPrivateMessage(event)) return;

    const userId = String(event.user_id ?? "");
    const nickname = event.sender?.nickname || userId;
    const rawSegments = normalizeIncomingSegments(event.message || []);

    await sendNotify(event.bot, {
      avatarUrl: getAvatarUrl(userId),
      lines: [
        "[好友消息]",
        `好友昵称：${nickname}`,
        `好友QQ：${userId}`,
        "消息：",
        "引用该消息回复",
      ],
      rawSegments,
    });
  });

  // 好友申请通知
  ctx.handle("request.friend", async (event) => {
    pushPendingFriendRequest(event);
    if (!getConfig().notifyFriendRequest) return;

    const userId = String(event.user_id ?? "");
    const comment = event.comment || "无";

    await sendNotify(event.bot, {
      avatarUrl: getAvatarUrl(userId),
      lines: [
        "[好友申请]",
        `好友QQ：${userId}`,
        `验证消息：${comment}`,
        "引用该消息回复「同意」或「拒绝」",
      ],
    });
  });

  // 群邀请通知
  ctx.handle("request.group.invite", async (event) => {
    await notifyGroupInvite(event);
  });

  // Bot被禁言通知
  ctx.handle("notice.group.ban", async (event) => {
    await notifyGroupBan(event);
  });

  // Bot被踢通知
  ctx.handle(
    "notice.group.decrease",
    async (event) => {
      await notifyGroupKick(event);
    },
  );

  // 引用回复处理
  ctx.handle("message", async (event) => {
    if (event.message_type !== "private") return;
    if (!ctx.isMaster?.(event)) return;

    // 带前缀的是指令，不做通知审批（.退群 123456 / .撤回）
    const text = (ctx.text(event) || "").trim();
    if (/^[./#]/.test(text)) return false;

    const quotedText = await resolveQuotedText(event);
    if (!quotedText) {
      return;
    }

    const target = parseQuotedApprovalTarget(quotedText);
    if (!target) {
      return;
    }

    const selfId = String(event.self_id ?? "").trim();
    const bot = event.bot;
    if (!bot) {
      await event.reply("Bot不可用", true);
      return true;
    }

    if (target.type === "friend_message") {
      const payload = extractReplyPayloadSegments(event);
      if (!payload.length) {
        await event.reply("回复内容不能为空", true);
        return true;
      }
      try {
        await bot.sendMessage({ type: "private", user_id: target.userId}, payload);
        await event.reply("done");
      } catch (err) {
        ctx.logger.error(
          `[admin notify] 回发好友消息失败: ${normalizeErrorMessage(err)}`,
        );
        await event.reply(`出错了，笨蛋～ ${String(err)}`, true);
      }
      return true;
    }

    if (target.type === "friend_request") {
      if (!isApproveText(text) && !isRejectText(text)) {
        await event.reply("请引用该消息回复「同意」或「拒绝」", true);
        return true;
      }
      const pending = shiftLatestFriendRequest(selfId, target.userId);
      if (!pending) {
        await event.reply("没找到待处理的好友申请", true);
        return true;
      }

      try {
        if (isApproveText(text)) {
          await pending.approve();
        } else {
          await pending.reject();
        }
        await event.reply("done");
      } catch (err) {
        ctx.logger.error(
          `[admin notify] 处理好友申请失败: ${normalizeErrorMessage(err)}`,
        );
        await event.reply(`出错了，笨蛋～ ${String(err)}`, true);
      }
      return true;
    }

    if (target.type === "group_ban") {
      if (text !== "退群") {
        await event.reply("请引用该消息回复「退群」", true);
        return true;
      }
      try {
        await bot.leaveGroup(String(target.groupId), false);
        await event.reply("done");
      } catch (err) {
        ctx.logger.error(
          `[admin notify] 引用退群失败: ${normalizeErrorMessage(err)}`,
        );
        await event.reply(`出错了，笨蛋～ ${String(err)}`, true);
      }
      return true;
    }

    if (target.type === "group_invite") {
      if (!isApproveText(text) && !isRejectText(text)) {
        await event.reply("请引用该消息回复「同意」或「拒绝」", true);
        return true;
      }

      const pending = shiftLatestGroupInvite(
        selfId,
        target.groupId,
        target.userId,
      );
      if (!pending) {
        await event.reply("没找到待处理的群邀请", true);
        return true;
      }

      try {
        if (isApproveText(text)) {
          await pending.approve();
        } else {
          await pending.reject();
        }
        await event.reply("done");
      } catch (err) {
        ctx.logger.error(
          `[admin notify] 处理群邀请失败: ${normalizeErrorMessage(err)}`,
        );
        await event.reply(`出错了，笨蛋～ ${String(err)}`, true);
      }
    }
  });
}
