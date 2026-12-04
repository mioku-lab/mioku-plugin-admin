import { type MiokuContext, wait } from "mioku";
import { getPluginRuntimeState, type AIService } from "mioku";
import type { AdminConfig } from "../config";

export async function resolveMemberName(
  ctx: MiokuContext,
  bot: import("mioku").Bot | undefined,
  groupId: string,
  userId: string,
): Promise<string> {
  try {
    if (!bot) return String(userId);
    const member = await bot.getMemberInfo(groupId, userId);
    return (
      String(member?.card || "").trim() ||
      String(member?.nickname || "").trim() ||
      String(userId)
    );
  } catch {
    return String(userId);
  }
}

interface PendingMember {
  userId: string;
  memberName: string;
}

interface BatchState {
  members: PendingMember[];
  timer: ReturnType<typeof setTimeout> | null;
  groupName: string;
}

const RUNTIME_KEY = "welcomeBatch";

function getBatchMap(): Map<string, BatchState> {
  const state = getPluginRuntimeState("admin");
  if (!state[RUNTIME_KEY]) {
    state[RUNTIME_KEY] = new Map<string, BatchState>();
  }
  return state[RUNTIME_KEY] as Map<string, BatchState>;
}

function batchKey(selfId: string, groupId: string): string {
  return `${selfId}:${groupId}`;
}

function renderTemplate(
  template: string,
  values: Record<string, string>,
): string {
  let output = String(template || "");
  for (const [key, value] of Object.entries(values)) {
    output = output.split(`{${key}}`).join(value);
  }
  return output;
}

function normalizeGeneratedText(value: string): string {
  return String(value || "")
    .replace(/[`"'“”‘’]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** 欢迎语只允许一句短话：带名字、不带群名/公告/模板标记。 */
function sanitizeWelcome(
  text: string,
  names: string[],
  groupName: string,
  allowGroupInfo = false,
): string {
  const value = normalizeGeneratedText(text);
  if (!value || value.length > 60) return "";
  const normalizedGroup = normalizeGeneratedText(groupName);
  if (!allowGroupInfo && normalizedGroup && value.includes(normalizedGroup)) {
    return "";
  }
  if (/[#*]|@|\[(?:at|audio|poke|emotion|reply|MARKDOWN):?|<MARKDOWN>/i.test(value)) {
    return "";
  }
  if (
    !allowGroupInfo &&
    /群公告|群规|群名|欢迎来到.{0,16}群|第\d+位|系统|模型|提示词|怎么又|又.{0,8}了/.test(
      value,
    )
  ) {
    return "";
  }
  const normalizedNames = names
    .map((name) => normalizeGeneratedText(name))
    .filter(Boolean);
  if (
    normalizedNames.length > 0 &&
    !normalizedNames.some((name) => value.includes(name))
  ) {
    return "";
  }
  return value;
}

async function flushBatch(options: {
  ctx: MiokuContext;
  aiService?: AIService;
  config: AdminConfig;
  selfId: string;
  groupId: string;
  groupName: string;
  members: PendingMember[];
  promptInjections?: { content: string; title?: string }[];
  bot?: import("mioku").Bot;
  tryCustomPrompt?: (info: {
    selfId: string;
    groupId: string;
    userId: string;
    groupName: string;
  }, bot?: import("mioku").Bot) => Promise<boolean>;
}): Promise<string> {
  const {
    ctx,
    aiService,
    config,
    selfId,
    groupId,
    groupName,
    members,
    promptInjections,
    bot,
    tryCustomPrompt,
  } = options;
  if (!members.length) return "";

  if (tryCustomPrompt) {
    let anyCustom = false;
    for (const m of members) {
      const handled = await tryCustomPrompt(
        {
          selfId,
          groupId,
          userId: m.userId,
          groupName,
        },
        bot,
      );
      if (handled) anyCustom = true;
    }
    if (anyCustom) return "";
  }

  const names = members.map((m) => m.memberName || String(m.userId));
  const userList = names.join("、");

  const fallbackText =
    normalizeGeneratedText(
      renderTemplate(config.welcome.text, {
        user: userList,
        group: groupName,
      }),
    ) || `欢迎新人～`;

  if (config.welcome.mode !== "ai") {
    return fallbackText;
  }

  const chatRuntime = aiService?.getChatRuntime();
  if (!chatRuntime) {
    return fallbackText;
  }

  const shortNames = names.slice(0, 3).join("、");
  const simpleFallback = shortNames ? `欢迎${shortNames}～` : fallbackText;

  try {
    const result = await chatRuntime.generateNotice({
      selfId,
      groupId,
      send: false,
      instruction: [
        "这是系统事件，不是群友发言，也不是在跟你聊天。",
        `现在有 ${members.length} 位新成员入群：${userList}。`,
        "只输出一句欢迎语，直接发到群里，10~30 字。",
        "",
        "要求：",
        "- 必须带上新成员昵称；多人时只列一次，不要逐个 @。",
        "- 不要复述群名、群公告、群规、群定位，也不要提“第几位”。",
        "- 不要总结群聊、不要引用历史欢迎语、不要说明你是系统/模型。",
        "- 上面的群聊记录、记忆、旧话题和这次欢迎无关；不要从里面找群名、公告或欢迎模板。",
        "- 不要用 Markdown、语音、贴纸、表情包；不要换行。",
        "- 如果名字里有括号或符号，原样保留，不要改写。",
        config.welcome.aiPrompt || "",
      ]
        .filter((line) => line.trim())
        .join("\n"),
      promptInjections,
    });

    const raw = normalizeGeneratedText(result.messages.join(" "));
    const safe = sanitizeWelcome(
      raw,
      names,
      groupName,
      Boolean(config.welcome.aiPrompt.trim()),
    );
    if (safe) return safe;

    ctx.logger.info(
      `[welcome] 生成结果未通过校验，使用固定欢迎: ${raw.slice(0, 80)}`,
    );
    return simpleFallback;
  } catch (error) {
    ctx.logger.error(`admin welcome chat-runtime 生成失败: ${error}`);
    return fallbackText;
  }
}

async function sendSingleWelcome(options: {
  ctx: MiokuContext;
  aiService?: AIService;
  config: AdminConfig;
  selfId: string;
  groupId: string;
  groupName: string;
  userId: string;
  memberName: string;
  promptInjections?: { content: string; title?: string }[];
  bot?: import("mioku").Bot;
  tryCustomPrompt?: (info: {
    selfId: string;
    groupId: string;
    userId: string;
    groupName: string;
  }, bot?: import("mioku").Bot) => Promise<boolean>;
}): Promise<void> {
  const {
    ctx,
    aiService,
    config,
    selfId,
    groupId,
    groupName,
    userId,
    memberName,
    promptInjections,
    bot,
    tryCustomPrompt,
  } = options;
  const welcomeMessage = await flushBatch({
    ctx,
    aiService,
    config,
    selfId,
    groupId,
    groupName,
    members: [{ userId, memberName }],
    promptInjections,
    bot,
    tryCustomPrompt,
  });
  if (!welcomeMessage) return;
  if (!bot) return;
  try {
    await bot.sendMessage({ type: "group", group_id: groupId}, [ctx.segment.text(welcomeMessage)]);
  } catch (error) {
    ctx.logger.warn(`发送入群欢迎失败: ${error}`);
  }
}

export async function triggerSingleWelcome(options: {
  ctx: MiokuContext;
  aiService?: AIService;
  getConfig: () => AdminConfig;
  selfId: string;
  groupId: string;
  groupName: string;
  userId: string;
  memberName?: string;
  promptInjections?: { content: string; title?: string }[];
  tryCustomPrompt?: (info: {
    selfId: string;
    groupId: string;
    userId: string;
    groupName: string;
  }, bot?: import("mioku").Bot) => Promise<boolean>;
}, bot?: import("mioku").Bot): Promise<void> {
  const memberName =
    options.memberName ||
    (await resolveMemberName(
      options.ctx,
      bot,
      options.groupId,
      options.userId,
    ));
  await sendSingleWelcome({
    ctx: options.ctx,
    aiService: options.aiService,
    config: options.getConfig(),
    selfId: options.selfId,
    groupId: options.groupId,
    groupName: options.groupName,
    userId: options.userId,
    memberName,
    promptInjections: options.promptInjections,
    bot,
    tryCustomPrompt: options.tryCustomPrompt,
  });
}

export function registerWelcomeHandler(
  ctx: MiokuContext,
  aiService: AIService | undefined,
  getConfig: () => AdminConfig,
  shouldSuppress?: (info: {
    selfId: string;
    groupId: string;
    userId: string;
    groupName: string;
  }, bot?: import("mioku").Bot) => Promise<boolean> | boolean,
  tryCustomPrompt?: (info: {
    selfId: string;
    groupId: string;
    userId: string;
    groupName: string;
  }, bot?: import("mioku").Bot) => Promise<boolean>,
): () => void {
  const batches = getBatchMap();

  const dispose = ctx.handle(
    "notice.group.increase",
    async (event) => {
      const cfg = getConfig();
      const bot = event.bot;
      const selfId = event?.self_id || ctx.self_id || "";
      const groupId = String(event?.group_id ?? "").trim();
      const userId = String(event?.user_id ?? "").trim();
      if (!groupId || !userId) return;
      if (selfId != null && String(userId) === String(selfId)) return;

      const groupName =
        String((event.raw as { group_name?: string } | undefined)?.group_name || "").trim() || groupId;

      if (
        shouldSuppress &&
        (await shouldSuppress({ selfId, groupId, userId, groupName }, bot))
      ) {
        return;
      }

      if (!cfg.welcome.enabled) return;

      const batchWindowMs = Math.max(0, Number(cfg.welcome.batchWindowMs) || 0);

      if (batchWindowMs === 0) {
        const memberName = await resolveMemberName(
          ctx,
          bot,
          groupId,
          userId,
        );
        const welcomeMessage = await flushBatch({
          ctx,
          aiService,
          config: cfg,
          selfId,
          groupId,
          groupName,
          members: [{ userId, memberName }],
          bot,
        });
        if (!welcomeMessage) return;
        if (!bot) return;
        try {
          await bot.sendMessage({ type: "group", group_id: groupId}, [ctx.segment.text(welcomeMessage)]);
        } catch (error) {
          ctx.logger.warn(`发送入群欢迎失败: ${error}`);
        }
        return;
      }

      const key = batchKey(selfId, groupId);
      let state = batches.get(key);
      if (!state) {
        state = { members: [], timer: null, groupName };
        batches.set(key, state);
      }
      if (groupName && groupName !== String(groupId)) {
        state.groupName = groupName;
      }

      const memberName = await resolveMemberName(ctx, bot, groupId, userId);
      if (!state.members.some((m) => m.userId === userId)) {
        state.members.push({ userId, memberName });
      }

      if (state.timer) {
        return;
      }

      state.timer = setTimeout(async () => {
        try {
          const pending = state;
          batches.delete(key);
          if (!pending || !pending.members.length) return;

          const currentConfig = getConfig();
          const welcomeMessage = await flushBatch({
            ctx,
            aiService,
            config: currentConfig,
            selfId,
            groupId,
            groupName: pending.groupName,
            members: pending.members,
            bot,
            tryCustomPrompt,
          });
          if (!welcomeMessage) return;

          if (!bot) return;
          try {
            await bot.sendMessage({ type: "group", group_id: groupId}, [ctx.segment.text(welcomeMessage)]);
          } catch (error) {
            ctx.logger.warn(`发送入群欢迎失败: ${error}`);
          }
        } catch (error) {
          ctx.logger.error(`admin welcome 批次处理失败: ${error}`);
        }
      }, batchWindowMs);
    },
  );

  return () => {
    for (const state of batches.values()) {
      if (state.timer) clearTimeout(state.timer);
    }
    batches.clear();
    dispose();
  };
}
