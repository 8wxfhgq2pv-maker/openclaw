import type { Bot } from "grammy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDraftState, ingestDraftLaneSegments } from "./bot-message-dispatch-draft.js";
import { createProgressState } from "./bot-message-dispatch-progress.js";
import type {
  TelegramDispatchTurn as Turn,
  TelegramDispatchTurnConfig as TurnConfig,
} from "./bot-message-dispatch.types.js";
import { createMockDraftApi } from "./draft-stream.api.test-helpers.js";

function createPartialTurn(api: ReturnType<typeof createMockDraftApi>): Turn {
  const config = {
    context: {
      ctxPayload: {},
      chatId: 123,
      threadSpec: { id: undefined, scope: "none" },
      route: {
        accountId: "default",
        agentId: "default",
        sessionKey: "agent:default:telegram:direct:123",
      },
    },
    bot: { api: api as unknown as Bot["api"] } as Bot,
    cfg: {},
    runtime: { log() {}, error() {}, exit() {} },
    replyToMode: "off",
    streamMode: "partial",
    textLimit: 4096,
    telegramCfg: {},
    opts: { token: "test", ownerAgentId: "default" },
    allowProviderPreview: true,
    chunkMode: "length",
    dispatchStartedAt: 0,
    isSuperseded: () => false,
    loadFreshSessionEntry: Object.assign(async () => ({ storePath: "/tmp" }), { clear() {} }),
    mediaLocalRoots: [],
    replyQuoteByMessageId: {},
    resolvedReasoningLevel: "off",
    richMessages: false,
    statusReactionController: null,
    tableMode: "off",
  } as unknown as TurnConfig;
  const turn = { ...config } as Turn;
  const state = createDraftState(config);
  Object.assign(turn, state);
  Object.assign(
    turn,
    createProgressState(config, state, () => turn),
  );
  return turn;
}

describe("Telegram partial draft first preview", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("sends a short first preview while the partial turn stays active", async () => {
    const api = createMockDraftApi();
    const turn = createPartialTurn(api);
    turn.progressCompositor.beginAssistantMessage();

    await ingestDraftLaneSegments(turn, { text: "Hi" });
    await turn.answerLane.stream?.waitForInFlight();
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(turn.answerLane.stream?.isStopped()).toBe(false);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(api.sendMessage.mock.calls.map((call) => call[1])).toEqual(["Hi"]);
    expect(turn.answerLane.stream?.isStopped()).toBe(false);
    await turn.answerLane.stream?.discard();
  });

  it("sends a longer first preview on the same partial turn without the short delay", async () => {
    const api = createMockDraftApi();
    const turn = createPartialTurn(api);
    turn.progressCompositor.beginAssistantMessage();

    await ingestDraftLaneSegments(turn, {
      text: "A longer preview which is over thirty characters.",
    });
    await turn.answerLane.stream?.waitForInFlight();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(api.sendMessage.mock.calls.map((call) => call[1])).toEqual([
      "A longer preview which is over thirty characters.",
    ]);
    await turn.answerLane.stream?.discard();
  });
});
