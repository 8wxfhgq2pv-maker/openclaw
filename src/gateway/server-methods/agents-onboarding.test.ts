import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveAgentDir } from "../../agents/agent-scope.js";
import { upsertAuthProfile } from "../../agents/auth-profiles/profiles.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../../agents/auth-profiles/runtime-snapshots.js";
import { runEmbeddedAgent as runEmbeddedAgentOwner } from "../../agents/embedded-agent.js";
import { fingerprintResolvedProviderAuth } from "../../agents/execution-auth-binding.js";
import { resolveApiKeyForProviderCore } from "../../agents/model-auth.js";
import * as config from "../../config/config.js";
import * as snapshots from "../../config/runtime-snapshot.js";
import {
  loadSessionEntryReadOnly,
  loadTranscriptEvents,
} from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { buildCatalogModel } from "../../plugin-sdk/provider-catalog.test-support.js";
import { createNonExitingRuntime } from "../../runtime.js";
import {
  activateSecretsRuntimeSnapshotWithSource,
  clearSecretsRuntimeSnapshot,
  prepareSecretsRuntimeSnapshot,
} from "../../secrets/runtime.js";
import { looksLikeSecretSentinel } from "../../secrets/sentinel.js";
import { writeSecretStoreEntry } from "../../secrets/store/secret-store.js";
import { AsyncWorkScope, getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { verifySetupInferenceConfig } from "../../system-agent/setup-inference-turn.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import * as sessionCreation from "../session-create-service.js";
import {
  completeAgentOnboarding,
  prepareAgentOnboarding,
  startAgentOnboardingConversation,
} from "./agents-onboarding.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

const { sendInternalChat, waitForAgentJob, verifySetupInferenceConfigOwner } = vi.hoisted(() => ({
  sendInternalChat: vi.fn(),
  waitForAgentJob: vi.fn(),
  verifySetupInferenceConfigOwner: {
    current: null as null | ((params: never) => Promise<unknown>),
  },
}));
// mock-isolation: hold the existing chat completion owner at its terminal boundary.
vi.mock(import("../agent-turn/agent-job.js"), () => ({ waitForAgentJob }));
// mock-isolation: inspect the prepared onboarding dispatch without running a second chat owner.
vi.mock(import("./chat-send-handler.js"), () => ({
  handleTrustedInternalChatSend: sendInternalChat,
}));

// mock-isolation: control inference availability without contacting a real provider.
vi.mock(import("../../system-agent/setup-inference-turn.js"), async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../system-agent/setup-inference-turn.js")>();
  verifySetupInferenceConfigOwner.current = actual.verifySetupInferenceConfig;
  return {
    ...actual,
    verifySetupInferenceConfig: vi.fn(actual.verifySetupInferenceConfig),
  };
});
// mock-isolation: creation-probe SecretRef coverage resolves auth without a live model.
vi.mock("../../agents/embedded-agent.js", () => ({ runEmbeddedAgent: vi.fn() }));
// mock-isolation: test durable transcript publication without a running Gateway event broadcaster.
vi.mock(import("./session-change-event.js"), () => ({ emitSessionsChanged: vi.fn() }));

const cfg: OpenClawConfig = {
  agents: { entries: { main: {} }, defaults: { model: "ollama/test-model" } },
  session: { mainKey: "home" },
};
const verified = { ok: true as const, modelRef: "ollama/test-model", latencyMs: 1 };
function invocation(runtimeConfig: OpenClawConfig = cfg, locale?: string) {
  return {
    req: { type: "req", id: "creation", method: "agents.create" },
    params: { locale },
    context: { getRuntimeConfig: () => runtimeConfig, isConfigReloadSettled: () => true },
    client: { connect: { client: { mode: "ui" }, scopes: ["operator.admin"] } },
    respond: vi.fn(),
  } as unknown as GatewayRequestHandlerOptions;
}
beforeEach(() => {
  vi.mocked(verifySetupInferenceConfig).mockReset();
  if (verifySetupInferenceConfigOwner.current) {
    vi.mocked(verifySetupInferenceConfig).mockImplementation(
      verifySetupInferenceConfigOwner.current,
    );
  }
  vi.mocked(runEmbeddedAgentOwner).mockReset();
  waitForAgentJob.mockReset().mockResolvedValue({
    status: "ok",
    terminalReply: { disposition: "visible", text: "Fixture personality greeting" },
  });
});
afterEach(() => {
  clearSecretsRuntimeSnapshot();
  clearRuntimeAuthProfileStoreSnapshots();
  vi.restoreAllMocks();
});
function activeConfig() {
  vi.spyOn(snapshots, "getRuntimeConfigAppliedHash").mockReturnValue(
    snapshots.hashRuntimeConfigValue(cfg),
  );
  vi.spyOn(config, "readConfigFileSnapshot").mockResolvedValue({
    exists: true,
    valid: true,
    sourceConfig: cfg,
    config: cfg,
    runtimeConfig: cfg,
    hash: "source-hash",
  } as Awaited<ReturnType<typeof config.readConfigFileSnapshot>>);
}
it("verifies primary inference before creation without using its output as the greeting", async () => {
  activeConfig();
  vi.mocked(verifySetupInferenceConfig).mockResolvedValue(verified);
  const options = invocation();
  const prepared = await prepareAgentOnboarding(options, "bot-stable", {
    name: "New agent",
    onboarding: true,
  });
  expect(prepared.expectedConfigHash).toBe("source-hash");
  expect(vi.mocked(verifySetupInferenceConfig).mock.calls[0]?.[0]).toMatchObject({
    agentId: "bot-stable",
    modelTarget: "primary",
    requireExecutionOwner: false,
  });
  expect(cfg.agents?.entries).not.toHaveProperty("bot-stable");
  options.context.getRuntimeConfig = () => ({ ...cfg });
  expect(prepared.assertCurrent).toThrow("Gateway settings changed");
});
it("rejects failed inference and settings drift before persistence", async () => {
  activeConfig();
  vi.mocked(verifySetupInferenceConfig).mockResolvedValueOnce({
    ok: false,
    status: "unavailable",
    error: "Provider offline",
  });
  await expect(
    prepareAgentOnboarding(invocation(), "bot-stable", { name: "New agent" }),
  ).rejects.toThrow("Provider offline");
  const options = invocation();
  vi.mocked(verifySetupInferenceConfig).mockImplementationOnce(async () => {
    options.context.getRuntimeConfig = () => ({ ...cfg });
    return verified;
  });
  await expect(
    prepareAgentOnboarding(options, "bot-stable", { name: "New agent" }),
  ).rejects.toThrow("Gateway settings changed");
});
it("verifies creation with a shared store-backed token SecretRef before publishing the agent", async () => {
  await withOpenClawTestState({ label: "create-store-token-secretref" }, async (state) => {
    const profileId = "github-copilot:github";
    const secretRef = {
      source: "store" as const,
      provider: "default",
      id: "GITHUB_COPILOT_TOKEN_CREATE_PROBE",
    };
    const token = "synthetic-copilot-create-probe-token";
    const runtimeConfig: OpenClawConfig = {
      agents: {
        defaults: { model: `github-copilot/claude-opus-5.5@${profileId}` },
        entries: {
          main: { workspace: path.join(state.root, "workspace-main") },
        },
      },
      auth: {
        profiles: {
          [profileId]: { provider: "github-copilot", mode: "token" },
        },
      },
      models: {
        providers: {
          "github-copilot": {
            api: "openai-completions",
            baseUrl: "https://api.githubcopilot.com",
            models: [buildCatalogModel("claude-opus-5.5")],
          },
        },
      },
      session: { mainKey: "home" },
      plugins: { enabled: false },
    };
    const mainDir = resolveAgentDir(runtimeConfig, "main");
    upsertAuthProfile({
      agentDir: mainDir,
      profileId,
      credential: { type: "token", provider: "github-copilot", tokenRef: secretRef },
    });
    await writeSecretStoreEntry({
      scope: { kind: "team" },
      name: secretRef.id,
      value: token,
      kind: "secret",
      allowedHosts: ["api.githubcopilot.com"],
      updatedBy: "test",
    });
    activateSecretsRuntimeSnapshotWithSource(
      await prepareSecretsRuntimeSnapshot({
        config: runtimeConfig,
        env: process.env,
        includeConfigRefs: false,
        manifestRegistry: { plugins: [] },
        loadablePluginOrigins: new Map(),
      }),
      runtimeConfig,
    );
    expect(resolveAgentDir(runtimeConfig, "bot-create").includes("bot-create")).toBe(true);
    expect(runtimeConfig.agents?.entries).not.toHaveProperty("bot-create");

    vi.mocked(runEmbeddedAgentOwner).mockImplementation(async (params) => {
      const { loadAuthProfileStoreForRuntimeAsync } =
        await import("../../agents/auth-profiles/store-runtime.js");
      const store = await loadAuthProfileStoreForRuntimeAsync(params.agentDir, {
        readOnly: true,
        allowKeychainPrompt: false,
        config: params.config,
        profileId,
      });
      expect(store.profiles[profileId]).toMatchObject({
        type: "token",
        provider: "github-copilot",
        tokenRef: secretRef,
      });
      const auth = await resolveApiKeyForProviderCore({
        cfg: params.config,
        provider: "github-copilot",
        modelId: "claude-opus-5.5",
        modelApi: "openai-completions",
        agentDir: params.agentDir,
        store,
        profileId,
        allowAuthProfileFallback: false,
        secretSentinels: true,
      });
      expect(looksLikeSecretSentinel(auth.apiKey ?? "")).toBe(true);
      params.onSuccessfulAuthBinding?.({
        agentHarnessId: "openclaw",
        modelId: "claude-opus-5.5",
        modelApi: "openai-completions",
        authFingerprint: fingerprintResolvedProviderAuth(auth),
        authProfileId: profileId,
      });
      return {
        meta: {
          durationMs: 1,
          finalAssistantVisibleText: "OK",
          executionTrace: {
            winnerProvider: "github-copilot",
            winnerModel: "claude-opus-5.5",
          },
        },
      };
    });

    const appliedHash = snapshots.hashRuntimeConfigValue(runtimeConfig);
    vi.spyOn(snapshots, "getRuntimeConfigAppliedHash").mockReturnValue(appliedHash);
    vi.spyOn(config, "readConfigFileSnapshot").mockResolvedValue({
      exists: true,
      valid: true,
      sourceConfig: runtimeConfig,
      config: runtimeConfig,
      runtimeConfig,
      hash: "source-hash",
    } as Awaited<ReturnType<typeof config.readConfigFileSnapshot>>);

    const options = invocation(runtimeConfig);
    options.context.getRuntimeConfig = () => runtimeConfig;
    // Force the real inference owner so this regression exercises credential handoff.
    vi.mocked(verifySetupInferenceConfig).mockImplementation(async (params) =>
      (verifySetupInferenceConfigOwner.current as typeof verifySetupInferenceConfig)({
        ...params,
        runtime: createNonExitingRuntime(),
      }),
    );

    const prepared = await prepareAgentOnboarding(options, "bot-create", {
      name: "SecretRef agent",
      onboarding: true,
    });
    expect(prepared.expectedConfigHash).toBe("source-hash");
    expect(runtimeConfig.agents?.entries).not.toHaveProperty("bot-create");
    expect(vi.mocked(runEmbeddedAgentOwner)).toHaveBeenCalledOnce();
    expect(vi.mocked(runEmbeddedAgentOwner).mock.calls[0]?.[0]).toMatchObject({
      agentId: "bot-create",
      agentDir: resolveAgentDir(runtimeConfig, "bot-create"),
    });
  });
});
it("persists the ordinary greeting before a detached model turn", async () => {
  await withOpenClawTestState({ label: "created-agent-onboarding" }, async () => {
    const runtimeConfig: OpenClawConfig = {
      ...cfg,
      agents: { entries: { main: { name: "Scout" } } },
    };
    const options = invocation(runtimeConfig, "pt-BR");
    const recordCreatedSession = vi.fn();
    options.sessionMutationAuthorization = {
      assertCurrent: vi.fn(),
      assertTargetCurrent: vi.fn(),
      recordCreatedSession,
    };
    const receipt = await completeAgentOnboarding(options, "main");
    expect(receipt).toEqual({ status: "completed", sessionKey: "agent:main:home" });
    const entry = loadSessionEntryReadOnly({ agentId: "main", sessionKey: receipt.sessionKey });
    expect(recordCreatedSession).toHaveBeenCalledOnce();
    expect(recordCreatedSession.mock.calls[0]?.[0].entry.initializationPending).toBeUndefined();
    expect(entry?.initializationPending).toBeUndefined();
    expect(entry?.sessionId).toBeTruthy();
    const events = await loadTranscriptEvents({
      agentId: "main",
      sessionKey: receipt.sessionKey,
      sessionId: entry!.sessionId,
    });
    const messages = events
      .filter(isRecord)
      .filter((event) => event.type === "message")
      .map((event) => event.message);
    expect(messages).toMatchObject([
      {
        role: "assistant",
        content: [{ type: "text", text: "Olá, sou Scout. Estou aqui para ajudar." }],
      },
    ]);
  });
});

it("prepares Template chat without a canned assistant greeting or model run", async () => {
  await withOpenClawTestState({ label: "template-empty-opening" }, async () => {
    const prospective: OpenClawConfig = { ...cfg, agents: { entries: { main: {}, scout: {} } } };
    sendInternalChat.mockClear();
    const receipt = await completeAgentOnboarding(invocation(), "scout", {
      config: prospective,
    });
    expect(receipt).toMatchObject({ status: "completed", sessionKey: "agent:scout:home" });
    const entry = loadSessionEntryReadOnly({ agentId: "scout", sessionKey: receipt.sessionKey });
    expect(entry?.sessionId).toBeTruthy();
    const events = await loadTranscriptEvents({
      agentId: "scout",
      sessionKey: receipt.sessionKey,
      sessionId: entry!.sessionId,
    });
    expect(events.filter(isRecord).filter((event) => event.type === "message")).toEqual([]);
    expect(sendInternalChat).not.toHaveBeenCalled();
  });
});

it("dispatches the four-role onboarding question without tools", async () => {
  const release = vi.fn();
  const work = new AsyncWorkScope();
  const options = invocation(cfg, "pt-BR");
  options.sessionMutationAuthorization = {
    retain: () => release,
  } as unknown as GatewayRequestHandlerOptions["sessionMutationAuthorization"];
  let sendWorkSignal: AbortSignal | undefined;
  sendInternalChat.mockReset().mockImplementation(async (request: GatewayRequestHandlerOptions) => {
    sendWorkSignal = getAsyncWorkSignal();
    request.respond(true, { status: "started" });
  });

  await work.track(() =>
    startAgentOnboardingConversation(options, "bot-stable", "agent:bot-stable:home"),
  );
  await work.drain();

  const [request, , internalOptions] = sendInternalChat.mock.calls[0]!;
  expect(request.params.message).toContain("pt-BR");
  for (const role of ["Chief of staff", "Researcher", "Writer", "Reviewer"]) {
    expect(request.params.message).toContain(role);
  }
  expect(request.params).toMatchObject({
    sessionKey: "agent:bot-stable:home",
    agentId: "bot-stable",
    idempotencyKey: "agents.create:bot-stable:onboarding-question",
    deliver: false,
    suppressCommandInterpretation: true,
    systemInputProvenance: {
      kind: "internal_system",
      sourceTool: "agents_create_onboarding",
    },
  });
  expect(internalOptions).toMatchObject({
    transcript: { display: false },
    toolsAllow: [],
  });
  expect(sendWorkSignal).toBeUndefined();
  expect(waitForAgentJob).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledOnce();
});
it("starts one Template greeting without tools and waits for its settlement", async () => {
  const release = vi.fn();
  const options = invocation();
  options.sessionMutationAuthorization = {
    retain: () => release,
  } as unknown as GatewayRequestHandlerOptions["sessionMutationAuthorization"];
  sendInternalChat.mockReset().mockImplementation(async (request: GatewayRequestHandlerOptions) => {
    request.respond(true, { status: "started" });
  });
  await startAgentOnboardingConversation(options, "scout", "agent:scout:home", "template");
  expect(sendInternalChat).toHaveBeenCalledOnce();
  const [request, , internal] = sendInternalChat.mock.calls[0]!;
  expect(request.params.message).toContain("SOUL");
  expect(request.params.message).not.toContain("Chief of staff");
  expect(request.params.systemInputProvenance).toEqual({
    kind: "internal_system",
    sourceTool: "agents_create_onboarding",
  });
  expect(internal).toMatchObject({
    transcript: { display: false },
    toolsAllow: [],
    deferWorkspaceBootstrap: true,
  });
  expect(waitForAgentJob).toHaveBeenCalledWith({
    runId: "agents.create:scout:template-greeting",
    source: "chat",
    timeoutMs: 120_000,
  });
  expect(release).toHaveBeenCalledOnce();
});

it("runs a chat-based Template opening hidden, under the agent's own tool policy", async () => {
  sendInternalChat.mockReset().mockImplementation(async (request: GatewayRequestHandlerOptions) => {
    request.respond(true, { status: "started" });
  });
  await startAgentOnboardingConversation(
    invocation(),
    "scout",
    "agent:scout:home",
    "template",
    "Fixture setup prompt",
  );
  const [request] = sendInternalChat.mock.calls[0]!;
  expect(request.params.message).toBe("Fixture setup prompt");
  expect(request.params).not.toHaveProperty("thinking");
  expect(request.params.systemInputProvenance).toEqual({
    kind: "internal_system",
    sourceTool: "template_add_setup",
  });
  expect(request.params.idempotencyKey).toMatch(/^agents.create:scout:template-setup:/);
  expect(waitForAgentJob).toHaveBeenLastCalledWith({
    runId: request.params.idempotencyKey,
    source: "chat",
    timeoutMs: 172_860_000,
  });
  const internal = sendInternalChat.mock.calls[0]![2];
  expect(internal).toEqual({
    transcript: { display: false },
    deferWorkspaceBootstrap: true,
    templateSetup: true,
  });
  await startAgentOnboardingConversation(
    invocation(),
    "scout",
    "agent:scout:home",
    "template",
    "Fixture setup prompt",
  );
  expect(sendInternalChat.mock.calls[1]![0].params).not.toHaveProperty("thinking");
  expect(sendInternalChat.mock.calls[1]![0].params.idempotencyKey).not.toBe(
    request.params.idempotencyKey,
  );
});

it("reports failed transcript admission without changing the already-created agent receipt", async () => {
  await withOpenClawTestState({ label: "onboarding-commit-refused" }, async () => {
    const options = invocation();
    options.sessionMutationCommitGuard = () => {
      throw new Error("Fixture session commit refused");
    };
    const result = await completeAgentOnboarding(options, "main");
    expect(result).toEqual({
      status: "error",
      sessionKey: "agent:main:home",
      error: expect.stringContaining("Fixture session commit refused"),
    });
    expect(
      loadSessionEntryReadOnly({ agentId: "main", sessionKey: "agent:main:home" }),
    ).toBeUndefined();
  });
});

it("reconciles an exact unpublished session when preparation throws after commit", async () => {
  await withOpenClawTestState({ label: "onboarding-lost-preparation-reply" }, async () => {
    const prospective: OpenClawConfig = {
      ...cfg,
      agents: { entries: { main: {}, "pending-fixture": {} } },
    };
    const create = sessionCreation.createGatewaySession;
    vi.spyOn(sessionCreation, "createGatewaySession").mockImplementationOnce(async (params) => {
      const created = await create(params);
      expect(created.ok).toBe(true);
      throw new Error("Fixture reply lost after durable commit");
    });
    const result = await completeAgentOnboarding(invocation(cfg), "pending-fixture", {
      config: prospective,
    });
    expect(result).toMatchObject({ status: "error" });
    expect(
      loadSessionEntryReadOnly({ agentId: "pending-fixture", sessionKey: result.sessionKey }),
    ).toBeUndefined();
  });
});

it.each([
  null,
  { status: "error", error: "Fixture provider failed" },
  { status: "ok", terminalReply: { disposition: "silent" } },
])("does not report the Template opening ready without visible output: %j", async (terminal) => {
  waitForAgentJob.mockResolvedValueOnce(terminal);
  sendInternalChat.mockReset().mockImplementation(async (request: GatewayRequestHandlerOptions) => {
    request.respond(true, { status: "started" });
  });
  await expect(
    startAgentOnboardingConversation(invocation(), "scout", "agent:scout:home", "template"),
  ).rejects.toThrow(/Template opening/);
});

it("reports failed Template opening admission instead of completing silently", async () => {
  sendInternalChat.mockReset().mockImplementation(async (request: GatewayRequestHandlerOptions) => {
    request.respond(false, undefined, {
      code: "UNAVAILABLE",
      message: "Fixture model unavailable",
    });
  });
  await expect(
    startAgentOnboardingConversation(invocation(), "scout", "agent:scout:home", "template"),
  ).rejects.toThrow("Fixture model unavailable");
});
