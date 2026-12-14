import { resolveAgentDir } from "../agents/agent-scope.js";
import {
  clearRuntimeAuthProfileStoreSnapshotCore,
  getRuntimeAuthProfileStoreCredentialsRevision,
  getRuntimeAuthProfileStoreSnapshotCore,
  setRuntimeAuthProfileStoreSnapshot,
} from "../agents/auth-profiles/runtime-snapshots.js";
import { withSetupCredentialAccess } from "../agents/auth-profiles/setup-access.js";
import { loadAuthProfileStoreWithoutExternalProfilesAsync } from "../agents/auth-profiles/store-runtime.js";
import type { AuthProfileCredential, AuthProfileStore } from "../agents/auth-profiles/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { parseSecretRef } from "../config/types.secrets.js";
import { resolveSystemAgentConfiguredRouteFromConfig } from "./inference-route.js";

function collectSecretRefProfiles(
  store: AuthProfileStore,
  defaults: Parameters<typeof parseSecretRef>[1],
  profileId?: string,
): AuthProfileStore["profiles"] {
  return Object.fromEntries(
    Object.entries(store.profiles).filter(([id, credential]) => {
      if (profileId && id !== profileId) {
        return false;
      }
      if (credential.type !== "api_key" && credential.type !== "token") {
        return false;
      }
      const refInput =
        credential.type === "api_key"
          ? (credential.keyRef ?? credential.key)
          : (credential.tokenRef ?? credential.token);
      return Boolean(parseSecretRef(refInput, defaults));
    }),
  );
}

/**
 * Give the read-only agents.create inference probe access to shared SecretRef
 * credentials the unpublished agent would inherit, without publishing the agent
 * or borrowing another agent's runtime snapshot.
 */
export async function withAgentCreationProbeCredentialAccess<T>(
  params: {
    config: OpenClawConfig;
    agentId: string;
    modelTarget?: "primary" | "utility";
    signal?: AbortSignal;
  },
  run: () => Promise<T>,
): Promise<T> {
  const route = await resolveSystemAgentConfiguredRouteFromConfig(params.config, params.agentId, {
    modelTarget: params.modelTarget,
  });
  const agentDir = route?.agentDir ?? resolveAgentDir(params.config, params.agentId);
  if (getRuntimeAuthProfileStoreSnapshotCore(agentDir)) {
    return await run();
  }
  const store = await loadAuthProfileStoreWithoutExternalProfilesAsync(agentDir, {
    readOnly: true,
    allowKeychainPrompt: false,
    config: params.config,
  });
  const secretProfiles = collectSecretRefProfiles(
    store,
    params.config.secrets?.defaults,
    route?.authProfileId,
  );
  const profileIds = Object.keys(secretProfiles);
  if (profileIds.length === 0) {
    return await run();
  }

  const credentialsRevision = getRuntimeAuthProfileStoreCredentialsRevision();
  const { prepareSecretsRuntimeSnapshot } = await import("../secrets/runtime.js");
  let prepared: Awaited<ReturnType<typeof prepareSecretsRuntimeSnapshot>>;
  try {
    prepared = await prepareSecretsRuntimeSnapshot({
      config: params.config,
      agentDirs: [agentDir],
      includeConfigRefs: false,
      loadAuthStore: async () =>
        ({
          version: store.version,
          profiles: structuredClone(secretProfiles),
        }) satisfies AuthProfileStore,
    });
  } catch {
    return await run();
  }
  if (prepared.authStoreCredentialsRevision !== credentialsRevision) {
    return await run();
  }
  const materializedStore = prepared.authStores[0]?.store;
  if (!materializedStore) {
    return await run();
  }

  if (profileIds.length === 1) {
    const profileId = profileIds[0]!;
    const source = secretProfiles[profileId] as AuthProfileCredential;
    const materialized = materializedStore.profiles[profileId];
    if (!materialized) {
      return await run();
    }
    return await withSetupCredentialAccess(
      {
        profileId,
        agentDir,
        signal: params.signal,
        runtimeCredential: {
          source: structuredClone(source),
          materialized: structuredClone(materialized),
          credentialsRevision,
        },
      },
      run,
    );
  }

  setRuntimeAuthProfileStoreSnapshot(materializedStore, agentDir);
  try {
    return await run();
  } finally {
    clearRuntimeAuthProfileStoreSnapshotCore(agentDir);
  }
}
