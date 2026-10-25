import type { Bot, MiokuContext, RouteEvent } from "mioku";

import { existsSync } from "fs";
import { tryGetMemberRole } from "../config";
import { resolveMemberName, triggerSingleWelcome } from "../notify/welcome";
import {
  getGroupVerifyConfig,
  hasCustomPrompt,
  upsertGroupVerifyConfig,
} from "./config";
import type {
  MemberJoinInfo,
  PendingVerify,
  VerifyController,
  VerifyControllerOptions,
} from "./types";
import { clearTimers, getPendingMap, pendingKey } from "./state";
import {
  addReaction,
  isIcqqReactionPass,
  isMilkyReactionPass,
  isOneBotReactionPass,
  sendReactionPrompt,
} from "./reaction";
import { isNumberAnswerCorrect, sendNumberPrompt } from "./number";
import { checkChiralAnswer, prepareChiral } from "./chiral";
import { getGroupPromptImagePath } from "../utils/prompt-image-store";

const PASS_REACTION_EMOJI_ID = "144";

const VERIFY_PASS_PROMPT_INJECTION = {
  title: "新成员通过入群验证",
  content: "这位新成员刚刚通过了入群验证，请在欢迎语中点到验证通过类似话语",
};

export function createVerifyController(
  options: VerifyControllerOptions,
): VerifyController {
  const {
    ctx,
    aiService,
    getConfig,
    getVerifyConfig,
    getWelcomeEnabled,
    setVerifyConfig,
  } = options;
  const pending = getPendingMap();

  async function disableGroupVerify(groupId: string, reason: string) {
    ctx.logger.warn(`admin verify 关闭群 ${groupId} 验证：${reason}`);
    try {
      await setVerifyConfig(
        upsertGroupVerifyConfig(getVerifyConfig(), groupId, { enabled: false }),
      );
    } catch (err) {
      ctx.logger.error(`admin verify 关闭群验证写回配置失败: ${err}`);
    }
  }

  async function recallMessage(bot: Bot, messageId: string) {
    try {
      await bot.recallMessage(messageId);
    } catch (err) {
      ctx.logger.warn(`admin verify 撤回消息失败: ${err}`);
    }
  }

  async function kickMember(bot: Bot, groupId: string, userId: string) {
    try {
      await bot.kickMember(groupId, userId, false);
    } catch (err) {
      ctx.logger.warn(`admin verify 踢出成员失败: ${err}`);
    }
  }

  function removePending(key: string) {
    const p = pending.get(key);
    if (p) {
      clearTimers(p);
      pending.delete(key);
    }
  }

  async function passVerification(p: PendingVerify, bot?: Bot) {
    if (p.passed) return;
    p.passed = true;
    clearTimers(p);
    pending.delete(pendingKey(p.selfId, p.groupId, p.userId));

    if (p.mode === "reaction" && p.promptMessageId && bot) {
      await addReaction(bot, p.promptMessageId, PASS_REACTION_EMOJI_ID, ctx);
    }

    if (!getWelcomeEnabled()) return;
    try {
      const customSent = await trySendCustomWelcome(
        {
          selfId: p.selfId,
          groupId: p.groupId,
          userId: p.userId,
          groupName: p.groupName,
        },
        bot,
      );
      if (customSent) return;
      await triggerSingleWelcome(
        {
          ctx,
          aiService,
          getConfig,
          selfId: p.selfId,
          groupId: p.groupId,
          groupName: p.groupName,
          userId: p.userId,
          memberName: p.memberName,
          promptInjections: [VERIFY_PASS_PROMPT_INJECTION],
        },
        bot ?? p.bot,
      );
    } catch (err) {
      ctx.logger.error(`admin verify 通过后欢迎失败: ${err}`);
    }
  }

  async function failKick(p: PendingVerify, reason: string, bot?: Bot) {
    clearTimers(p);
    pending.delete(pendingKey(p.selfId, p.groupId, p.userId));
    const cfg = getVerifyConfig();
    if (!cfg.kickOnFail) return;
    const target = bot ?? p.bot;
    if (!target) return;
    ctx.logger.info(
      `admin verify 踢出群 ${p.groupId} 用户 ${p.userId}（${reason}）`,
    );
    await kickMember(target, p.groupId, p.userId);
  }

  async function timeoutExpire(p: PendingVerify, bot?: Bot) {
    p.timeoutTimer = null;
    const cfg = getVerifyConfig();
    if (!cfg.kickOnTimeout) {
      pending.delete(pendingKey(p.selfId, p.groupId, p.userId));
      return;
    }
    const target = bot ?? p.bot;
    if (!target) {
      pending.delete(pendingKey(p.selfId, p.groupId, p.userId));
      return;
    }
    try {
      await target.sendMessage({ type: "group", group_id: p.groupId }, [
        ctx.segment.at(String(p.userId)),
        ctx.segment.text(" 验证超时啦，下次再来哦～"),
      ]);
    } catch (err) {
      ctx.logger.warn(`admin verify 超时提示发送失败: ${err}`);
    }
    ctx.logger.info(`admin verify 超时踢出群 ${p.groupId} 用户 ${p.userId}`);
    await kickMember(target, p.groupId, p.userId);
    pending.delete(pendingKey(p.selfId, p.groupId, p.userId));
  }

  async function startVerification(
    info: MemberJoinInfo,
    bot?: Bot,
    skipDelay = false,
  ): Promise<boolean> {
    const cfg = getVerifyConfig();
    const groupCfg = getGroupVerifyConfig(cfg, info.groupId);
    if (!groupCfg.enabled) return false;

    if (!bot) return false;

    const botRole = await tryGetMemberRole(bot, info.groupId, info.selfId);
    if (botRole === undefined) {
      ctx.logger.warn(
        `admin verify 无法确认 Bot 在群 ${info.groupId} 的身份，本次跳过身份校验`,
      );
    } else if (botRole !== "owner" && botRole !== "admin") {
      try {
        await bot.sendMessage({ type: "group", group_id: info.groupId }, [
          ctx.segment.text("我在不是管理员，没法入群验证啦，本群验证已关闭~"),
        ]);
      } catch (err) {
        ctx.logger.warn(`admin verify 提醒本群验证关闭失败: ${err}`);
      }
      await disableGroupVerify(
        info.groupId,
        `Bot 群内身份为 ${botRole}，非群主/管理员`,
      );
      return false;
    }

    const mode = groupCfg.mode;
    const memberName = await resolveMemberName(
      ctx,
      bot,
      info.groupId,
      info.userId,
    );

    const key = pendingKey(info.selfId, info.groupId, info.userId);
    // 同一成员可能因重复的入群事件被启动多次验证。先清掉旧条目，
    // 否则旧条目残留的超时定时器会在新流程通过后仍把人踢出。
    removePending(key);

    const entry: PendingVerify = {
      selfId: info.selfId,
      groupId: info.groupId,
      userId: info.userId,
      memberName,
      groupName: info.groupName,
      mode,
      bot,
      invalidCount: 0,
      startedAt: Date.now(),
      passed: false,
      timeoutTimer: null,
      delayTimer: null,
    };
    if (mode === "reaction") {
      entry.reactionEmojiId = cfg.reactionEmojiId;
    }

    pending.set(key, entry);

    if (mode === "reaction") {
      const delay = skipDelay ? 0 : Math.max(0, cfg.reactionDelayMs);
      entry.delayTimer = setTimeout(() => {
        entry.delayTimer = null;
        void sendReactionPrompt(ctx, cfg, entry);
      }, delay);
    } else if (mode === "number") {
      void sendNumberPrompt(ctx, cfg, entry);
    } else if (mode === "chiral") {
      const ok = await prepareChiral(ctx, cfg, entry);
      if (!ok) {
        // 验证服务不可用时放行，避免误伤
        removePending(key);
        return false;
      }
    }

    entry.timeoutTimer = setTimeout(
      () => {
        void timeoutExpire(entry, bot);
      },
      Math.max(1000, cfg.verifyTimeoutMs),
    );

    return true;
  }

  async function onGroupMessage(event: RouteEvent<"message.group">) {
    if (event?.message_type !== "group") return;
    const selfId = String(event?.self_id ?? "").trim();
    const groupId = String(event?.group_id ?? "").trim();
    const userId = String(event?.user_id ?? "").trim();
    if (!selfId || !groupId || !userId) return;
    if (userId === selfId) return;

    const key = pendingKey(selfId, groupId, userId);
    const p = pending.get(key);
    if (!p || p.passed) return;

    const cfg = getVerifyConfig();
    const text = ctx.text(event) || "";
    const messageId = String(event?.message_id ?? "").trim();
    const bot = event.bot;

    if (p.mode === "number" && isNumberAnswerCorrect(p, text)) {
      await passVerification(p, bot);
      return;
    }

    if (p.mode === "chiral") {
      const result = checkChiralAnswer(p, text);
      if (result.status === "pass") {
        await passVerification(p, bot);
        return;
      }
      if (result.status === "progress") {
        if (bot) {
          try {
            await bot.sendMessage({ type: "group", group_id: groupId }, [
              ctx.segment.at(String(userId)),
              ctx.segment.text(` 答对一部分啦，还差 ${result.remaining} 个哦~`),
            ]);
          } catch (err) {
            ctx.logger.warn(`admin verify 手性碳进度提示发送失败: ${err}`);
          }
        }
        return;
      }
    }

    if (messageId && bot) {
      await recallMessage(bot, messageId);
    }

    p.invalidCount += 1;
    if (p.invalidCount >= cfg.maxInvalidMessages) {
      await failKick(p, `连续 ${cfg.maxInvalidMessages} 次无关消息`, bot);
    }
  }

  async function onGroupReaction(
    event: RouteEvent<"notice.group.reaction">,
    match: (
      p: PendingVerify,
      event: RouteEvent<"notice.group.reaction">,
    ) => boolean,
  ) {
    const selfId = String(event?.self_id ?? "").trim();
    const groupId = String(event?.group_id ?? "").trim();
    const userId = String(event?.user_id ?? "").trim();
    if (!selfId || !groupId || !userId) return;
    if (userId === selfId) return;

    const key = pendingKey(selfId, groupId, userId);
    const p = pending.get(key);
    if (!p || p.passed || p.mode !== "reaction") return;

    if (match(p, event)) {
      await passVerification(p, event.bot);
    }
  }

  const messageDispose = ctx.handle("message.group", async (event) => {
    try {
      await onGroupMessage(event);
    } catch (err) {
      ctx.logger.error(`admin verify message 处理失败: ${err}`);
    }
  });

  const reactionDisposers = [
    ctx.handle("onebotv11:notice.group.reaction", async (event) => {
      try {
        await onGroupReaction(event, isOneBotReactionPass);
      } catch (err) {
        ctx.logger.error(`admin verify reaction 处理失败: ${err}`);
      }
    }),
    ctx.handle("icqq:notice.group.reaction", async (event) => {
      try {
        await onGroupReaction(event, isIcqqReactionPass);
      } catch (err) {
        ctx.logger.error(`admin verify reaction 处理失败: ${err}`);
      }
    }),
    ctx.handle("milky:notice.group.reaction", async (event) => {
      try {
        await onGroupReaction(event, isMilkyReactionPass);
      } catch (err) {
        ctx.logger.error(`admin verify reaction 处理失败: ${err}`);
      }
    }),
  ];

  const decreaseDispose = ctx.handle("notice.group.decrease", async (event) => {
    const selfId = String(event?.self_id ?? "").trim();
    const groupId = String(event?.group_id ?? "").trim();
    const userId = String(event?.user_id ?? "").trim();
    if (!selfId || !groupId || !userId) return;
    const key = pendingKey(selfId, groupId, userId);
    if (!pending.has(key)) return;
    removePending(key);
    ctx.logger.info(
      `admin verify 成员 ${userId} 退出群 ${groupId}，清除验证队列`,
    );
  });

  async function restartVerification(
    info: MemberJoinInfo,
    bot?: Bot,
  ): Promise<boolean> {
    removePending(pendingKey(info.selfId, info.groupId, info.userId));
    return startVerification(info, bot, true);
  }

  async function bypassVerification(info: MemberJoinInfo): Promise<void> {
    removePending(pendingKey(info.selfId, info.groupId, info.userId));
  }

  async function trySendCustomWelcome(
    info: MemberJoinInfo,
    bot?: Bot,
  ): Promise<boolean> {
    const groupCfg = getGroupVerifyConfig(getVerifyConfig(), info.groupId);
    if (!hasCustomPrompt(groupCfg)) return false;
    if (!bot) return false;
    const target = bot;
    const segments: any[] = [];
    const prompt = String(groupCfg.customPrompt || "").trim();
    if (prompt) {
      segments.push(ctx.segment.text(prompt));
    }
    const filename = String(groupCfg.promptImage || "").trim();
    if (filename) {
      const imagePath = getGroupPromptImagePath(info.groupId, filename);
      if (!existsSync(imagePath)) {
        ctx.logger.warn(`admin verify 自定义入群提示图片缺失: ${imagePath}`);
      } else {
        segments.push(ctx.segment.image(`file://${imagePath}`));
      }
    }
    if (!segments.length) return false;
    try {
      await target.sendMessage(
        { type: "group", group_id: info.groupId },
        segments,
      );
      return true;
    } catch (err) {
      ctx.logger.error(`admin verify 发送自定义入群提示失败: ${err}`);
      return false;
    }
  }

  return {
    handleMemberJoin: startVerification,
    restartVerification,
    bypassVerification,
    trySendCustomWelcome,
    dispose() {
      for (const p of pending.values()) clearTimers(p);
      pending.clear();
      messageDispose();
      for (const dispose of reactionDisposers) dispose();
      decreaseDispose();
    },
  };
}
