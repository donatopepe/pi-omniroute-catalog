import { readFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type { Provider } from "@earendil-works/pi-ai";
import { createProvider, openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import {
  createNativeProvider,
  fetchCatalog,
  parseServerEntries,
  selectProviderIds,
  withCacheUsage,
} from "./omniroute-catalog-core.mjs";

const PROVIDER_ID = "omniroute";
const AGENT_DIR = pathToFileURL(join(getAgentDir(), sep));
const CONFIG_PATH = new URL("omniroute.json", AGENT_DIR);
const SHARED_CONFIG_CANDIDATES = [
  CONFIG_PATH,
  new URL("file:///home/public/Config_Pi_Agent/omniroute.json"),
];
const PROFILE_CONFIG_PATHS: Record<string, URL[]> = {
  localhost: [
    new URL("localhost/omniroute.json", AGENT_DIR),
    new URL("file:///home/public/Config_Pi_Agent/localhost/omniroute.json"),
  ],
  lan: [
    new URL("lan/omniroute.json", AGENT_DIR),
    new URL("file:///home/public/Config_Pi_Agent/lan/omniroute.json"),
  ],
  zerotier: [
    new URL("zerotier/omniroute.json", AGENT_DIR),
    new URL("file:///home/public/Config_Pi_Agent/zerotier/omniroute.json"),
  ],
};

type OmniRouteConfig = {
  providerId: string;
  baseUrl: string;
  api: string;
  apiKey: string;
  requestTimeoutMs: number;
  contextWindowFallback: number;
  maxTokensFallback: number;
  persistCatalog: boolean;
  refreshOnStartup: boolean;
};

type OmniRouteModel = ProviderModelConfig & {
  api: string;
  provider: string;
  baseUrl: string;
};

type ServerEntry = {
  id: string;
  enabled: boolean;
  config: OmniRouteConfig;
  state: { models: OmniRouteModel[] };
};

type RawConfig = Record<string, unknown>;

function asRecord(value: unknown): RawConfig {
  return typeof value === "object" && value !== null ? value as RawConfig : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

async function readOptionalConfig(path: URL): Promise<RawConfig | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as RawConfig;
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error
      ? String(error.code)
      : undefined;
    if (code === "ENOENT") return undefined;
    throw error;
  }
}

async function loadLegacyConfig(shared: RawConfig): Promise<ServerEntry[]> {
  const requestedProfile = asString(process.env.PI_OMNIROUTE_PROFILE);
  const profile = requestedProfile ?? asString(shared.profile) ?? "localhost";
  const profilePaths = PROFILE_CONFIG_PATHS[profile] ?? [];
  let raw: RawConfig | undefined;

  for (const path of profilePaths) {
    raw = await readOptionalConfig(path);
    if (raw) break;
  }

  // Fall back to the shared profile map when no profile-specific file exists.
  raw ??= shared;
  const profileUrl = asRecord(raw.endpoints)[profile];
  const baseUrl = asString(profileUrl) ?? asString(raw.baseUrl);
  if (!baseUrl) {
    throw new Error(`Missing baseUrl in ${CONFIG_PATH.pathname}`);
  }

  return parseServerEntries({ ...raw, baseUrl }) as ServerEntry[];
}

async function loadServerEntries(): Promise<ServerEntry[]> {
  let shared: RawConfig | undefined;
  for (const path of SHARED_CONFIG_CANDIDATES) {
    shared = await readOptionalConfig(path);
    if (shared) break;
  }
  if (!shared) throw new Error("No OmniRoute config found");

  const isLegacy = "profile" in shared || "baseUrl" in shared || "endpoints" in shared;
  const entries = isLegacy
    ? await loadLegacyConfig(shared)
    : parseServerEntries(shared) as ServerEntry[];

  return entries.map((entry) => ({ ...entry, state: { models: [] } }));
}

function maxRefreshTimeout(servers: ServerEntry[]): number {
  return Math.max(...servers.map((server) => server.config.requestTimeoutMs)) + 1_000;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function describeFailures(errors: ReadonlyMap<string, Error>): string {
  return [...errors.entries()]
    .map(([provider, error]) => `${provider}: ${error.message}`)
    .join("; ");
}

async function refreshServers(context: ExtensionContext, servers: ServerEntry[]): Promise<ReadonlyMap<string, Error>> {
  if (servers.length === 0) return new Map();
  const result = await context.modelRegistry.refresh({
    providers: servers.map((server) => server.id),
    allowNetwork: true,
    force: true,
    // One outer deadline is later than every per-server timeout.
    signal: AbortSignal.timeout(maxRefreshTimeout(servers)),
  });
  return result.errors;
}

export default async function omnirouteCatalog(pi: ExtensionAPI): Promise<void> {
  const servers = await loadServerEntries();

  // Prime every enabled provider independently so online catalogs are available
  // before Pi resolves the initial model. One unavailable server is isolated.
  await Promise.all(servers.map(async (server) => {
    try {
      server.state.models = await fetchCatalog(
        server.config,
        AbortSignal.timeout(server.config.requestTimeoutMs),
      );
    } catch (error) {
      server.state.models = [];
      console.warn(`[omniroute:${server.id}] startup catalog unavailable: ${errorMessage(error)}`);
    }
  }));

  const api = withCacheUsage(openAICompletionsApi());
  for (const server of servers) {
    pi.registerProvider(createNativeProvider(server, createProvider, api) as Provider);
  }

  const startupServers = servers.filter((server) => server.config.refreshOnStartup);
  if (startupServers.length > 0) {
    pi.on("session_start", async (_event, context) => {
      try {
        const errors = await refreshServers(context, startupServers);
        if (errors.size > 0 && context.hasUI) {
          context.ui.notify(
            `OmniRoute refresh failed: ${describeFailures(errors)}. Unavailable server models were removed.`,
            "warning",
          );
        }
      } catch (error) {
        if (context.hasUI) {
          context.ui.notify(`OmniRoute refresh failed: ${errorMessage(error)}`, "warning");
        }
      }
    });
  }

  pi.registerCommand("omniroute-refresh", {
    description: "Refresh all enabled OmniRoute catalogs, or one named server",
    handler: async (args, context) => {
      const target = args.trim();
      const providerIds = selectProviderIds(servers, target);
      if (target && providerIds.length === 0) {
        context.ui.notify(`Unknown or disabled OmniRoute server: ${target}`, "error");
        return;
      }
      if (providerIds.length === 0) {
        context.ui.notify("No enabled OmniRoute servers are configured.", "warning");
        return;
      }

      const selectedServers = servers.filter((server) => providerIds.includes(server.id));
      try {
        const errors = await refreshServers(context, selectedServers);
        if (errors.size > 0) {
          context.ui.notify(
            `OmniRoute refresh completed with failures: ${describeFailures(errors)}. Other servers continued.`,
            "warning",
          );
          return;
        }
        context.ui.notify(`OmniRoute catalogs refreshed: ${providerIds.join(", ")}.`, "info");
      } catch (error) {
        context.ui.notify(`OmniRoute refresh failed: ${errorMessage(error)}`, "error");
      }
    },
  });
}
