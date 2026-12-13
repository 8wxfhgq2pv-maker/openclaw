import { describe, expect, it } from "vitest";
import { makeEmptyPluginMetadataOwners } from "../../plugins/plugin-metadata-empty.test-support.js";
import type { PluginMetadataSnapshotOwnerMaps } from "../../plugins/plugin-metadata-snapshot.types.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import { applyConfiguredProviderOverrides } from "./model.configured-overrides.js";
import { createProviderRuntimeTestMock } from "./model.provider-runtime.test-support.js";

const providerMetadataOwners: PluginMetadataSnapshotOwnerMaps = {
  ...makeEmptyPluginMetadataOwners(),
  providerEndpoints: [
    { endpointClass: "anthropic-public", hosts: ["api.anthropic.com"] },
    { endpointClass: "vercel-ai-gateway", hosts: ["ai-gateway.vercel.sh"] },
  ],
};
const catalogModel: ProviderRuntimeModel = {
  id: "claude-sonnet-4-6",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1,
  maxTokens: 1,
  name: "Claude Sonnet 4.6",
  provider: "anthropic",
  api: "anthropic-messages",
  baseUrl: "https://api.anthropic.com",
};

function resolveRoute(baseUrl: string) {
  return applyConfiguredProviderOverrides({
    provider: "anthropic",
    modelId: catalogModel.id,
    discoveredModel: catalogModel,
    providerConfig: { api: "anthropic-messages", baseUrl, models: [] },
    manifestAlias: { provider: "anthropic" },
    providerMetadataOwners,
    runtimeHooks: createProviderRuntimeTestMock({ handledDynamicProviders: [] }),
  });
}

describe("configured model proxy routing", () => {
  it.each([
    ["https://api.anthropic.com", "preferred"],
    ["https://proxy.example.com", undefined],
  ])(
    "resolves catalog capabilities independently of configured output limits at %s",
    (baseUrl, expectedCodeMode) => {
      const staticCatalogModel: ProviderRuntimeModel = {
        ...catalogModel,
        contextWindow: 32_000,
        maxTokens: 2048,
        compat: { codeMode: "preferred", supportsTemperature: false },
      };
      const resolved = applyConfiguredProviderOverrides({
        provider: "anthropic",
        modelId: catalogModel.id,
        discoveredModel: {
          ...staticCatalogModel,
          maxTokens: 512,
          maxTokensSource: "configured",
          compat: { codeMode: "capable" },
        },
        providerConfig: { api: "anthropic-messages", baseUrl, models: [] },
        manifestAlias: { provider: "anthropic" },
        providerMetadataOwners,
        getStaticCatalogModel: () => staticCatalogModel,
        runtimeHooks: createProviderRuntimeTestMock({ handledDynamicProviders: [] }),
      });
      expect(resolved?.maxTokens).toBe(512);
      expect(resolved?.maxTokensSource).toBe("configured");
      expect(resolved?.compat?.codeMode).toBe(expectedCodeMode);
      expect(resolved?.compat?.supportsTemperature).toBe(expectedCodeMode ? false : undefined);
    },
  );

  it("keeps catalog models routed through Vercel AI Gateway as operator proxy routes", () => {
    expect(resolveRoute("https://ai-gateway.vercel.sh")?.baseUrl).toBe(
      "https://ai-gateway.vercel.sh",
    );
    expect(resolveRoute("https://proxy.example.com")?.baseUrl).toBe("https://proxy.example.com");
  });
});

const chatgptCatalogCompat = {
  cachesInstructions: false,
  codeMode: "preferred" as const,
  supportsTemperature: false,
};
const publicOpenAIRoute = {
  api: "openai-responses" as const,
  baseUrl: "https://api.openai.com/v1",
};
const chatgptRoute = {
  api: "openai-chatgpt-responses" as const,
  baseUrl: "https://chatgpt.com/backend-api/codex",
};

function resolveChatGPTRow(options: { configured: boolean }) {
  const staticCatalogModel: ProviderRuntimeModel = {
    ...catalogModel,
    provider: "openai",
    id: "gpt-6.2-astra",
    name: "GPT-6.2 Astra",
    ...publicOpenAIRoute,
    contextWindow: 1_050_000,
    maxTokens: 128_000,
    compat: { ...chatgptCatalogCompat, supportsTools: true },
  };
  const discoveredModel: ProviderRuntimeModel = {
    ...staticCatalogModel,
    ...chatgptRoute,
    maxTokensSource: options.configured ? "configured" : "discovered",
    compat: chatgptCatalogCompat,
  };
  return applyConfiguredProviderOverrides({
    provider: "openai",
    modelId: discoveredModel.id,
    discoveredModel,
    providerConfig: {
      ...chatgptRoute,
      auth: "oauth",
      models: options.configured
        ? [
            {
              id: discoveredModel.id,
              name: discoveredModel.name,
              reasoning: true,
              input: ["text", "image"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 1_050_000,
              contextTokens: 272_000,
              maxTokens: 128_000,
            },
          ]
        : [],
    },
    manifestAlias: { provider: "openai" },
    providerMetadataOwners: {
      ...providerMetadataOwners,
      providerEndpoints: [
        ...providerMetadataOwners.providerEndpoints,
        {
          endpointClass: "openai-public",
          hosts: ["api.openai.com"],
          hostSuffixes: [".api.openai.com"],
        },
        { endpointClass: "openai", hosts: ["chatgpt.com"] },
      ],
    },
    preferDiscoveredModelMetadata: true,
    getStaticCatalogModel: () => staticCatalogModel,
    runtimeHooks: createProviderRuntimeTestMock({ handledDynamicProviders: [] }),
  });
}

describe("ChatGPT catalog compat on a configured row", () => {
  it("keeps catalog compat for a minimal gpt-6.2-astra row on the ChatGPT route", () => {
    const catalogOnly = resolveChatGPTRow({ configured: false });
    const configured = resolveChatGPTRow({ configured: true });

    expect(catalogOnly?.compat).toEqual(chatgptCatalogCompat);
    expect(configured).toMatchObject({
      api: chatgptRoute.api,
      baseUrl: chatgptRoute.baseUrl,
      maxTokens: 128_000,
      maxTokensSource: "configured",
    });
    expect(configured?.compat).toEqual(chatgptCatalogCompat);
  });
});

it.each(["provider", "model"] as const)(
  "honors an explicit %s GenerateContent override over Flash's catalog route",
  (scope) => {
    const model: ProviderRuntimeModel = {
      ...catalogModel,
      provider: "google",
      id: "gemini-3.8-flash",
      name: "Gemini Flash",
      api: "google-interactions",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    };
    const resolved = applyConfiguredProviderOverrides({
      provider: "google",
      modelId: model.id,
      discoveredModel: model,
      providerConfig: {
        baseUrl: model.baseUrl,
        ...(scope === "provider" ? { api: "google-generative-ai" as const } : {}),
        models:
          scope === "model"
            ? [
                {
                  id: model.id,
                  name: model.name,
                  api: "google-generative-ai" as const,
                  reasoning: false,
                  input: ["text" as const],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 1,
                  maxTokens: 1,
                },
              ]
            : [],
      },
      manifestAlias: { provider: "google" },
      providerMetadataOwners,
      runtimeHooks: createProviderRuntimeTestMock({ handledDynamicProviders: [] }),
    });
    expect(resolved).toMatchObject({
      id: model.id,
      api: "google-generative-ai",
      baseUrl: model.baseUrl,
    });
  },
);
