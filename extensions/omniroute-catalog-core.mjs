const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_TOKENS = 16_384;

function asRecord(value) {
  return typeof value === "object" && value !== null ? value : {};
}

function asString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function positiveNumber(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function normalizeConfig(value, providerId) {
  const raw = asRecord(value);
  const baseUrl = asString(raw.baseUrl);
  if (!baseUrl) return undefined;
  return {
    providerId,
    baseUrl: baseUrl.replace(/\/$/u, ""),
    api: asString(raw.api) ?? "openai-completions",
    apiKey: asString(raw.apiKey) ?? "omniroute-local",
    requestTimeoutMs: positiveNumber(raw.requestTimeoutMs, DEFAULT_TIMEOUT_MS),
    contextWindowFallback: positiveNumber(raw.contextWindowFallback, DEFAULT_CONTEXT_WINDOW),
    maxTokensFallback: positiveNumber(raw.maxTokensFallback, DEFAULT_MAX_TOKENS),
    persistCatalog: raw.persistCatalog !== false,
    refreshOnStartup: raw.refreshOnStartup !== false,
  };
}

export function parseServerEntries(raw) {
  const root = asRecord(raw);
  const isLegacyConfig = "baseUrl" in root || "profile" in root || "endpoints" in root;
  if (isLegacyConfig) {
    const config = normalizeConfig(root, "omniroute");
    return config ? [{ id: "omniroute", enabled: true, config }] : [];
  }

  return Object.entries(root).flatMap(([id, value]) => {
    const server = asRecord(value);
    if (server.enabled !== true) return [];
    const config = normalizeConfig(server, id);
    return config ? [{ id, enabled: true, config }] : [];
  });
}

function hasCapability(model, ...names) {
  const capabilities = asRecord(model.capabilities);
  return names.some((name) => capabilities[name] === true || capabilities[name] === "true");
}

function supportsImage(model) {
  const modalities = Array.isArray(model.input_modalities) ? model.input_modalities : [];
  return modalities.some((value) => value === "image" || value === "vision") || hasCapability(model, "vision", "image");
}

function parsePricing(model) {
  const pricing = asRecord(model.pricing);
  const numberOrZero = (value) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
  return {
    input: numberOrZero(pricing.input),
    output: numberOrZero(pricing.output),
    cacheRead: numberOrZero(pricing.cached ?? pricing.cache_read),
    cacheWrite: numberOrZero(pricing.cache_creation ?? pricing.cache_write),
  };
}

function modelToPi(value, config) {
  const model = asRecord(value);
  const id = asString(model.id);
  if (!id) return undefined;

  const contextWindow = positiveNumber(model.context_length ?? model.max_input_tokens, config.contextWindowFallback);
  const maxTokens = positiveNumber(model.max_output_tokens, config.maxTokensFallback);
  const reasoning = hasCapability(model, "reasoning", "thinking") || id.startsWith("auto/");

  return {
    api: config.api,
    provider: config.providerId,
    baseUrl: config.baseUrl,
    id,
    name: asString(model.name) ?? id,
    reasoning,
    input: supportsImage(model) ? ["text", "image"] : ["text"],
    cost: parsePricing(model),
    contextWindow,
    maxTokens,
    ...(reasoning ? {
      thinkingLevelMap: {
        off: "none",
        minimal: "low",
        low: "low",
        medium: "medium",
        high: "high",
        xhigh: "xhigh",
        max: "max",
      },
    } : {}),
    compat: {
      supportsDeveloperRole: false,
      supportsReasoningEffort: true,
      // x-session-id: OmniRoute uses it for account stickiness and the Codex cache key.
      sendSessionAffinityHeaders: true,
      sessionAffinityFormat: "openrouter",
      ...(/^(cc|claude)\//.test(id) ? { cacheControlFormat: "anthropic" } : {}),
    },
  };
}

export async function fetchCatalog(config, signal, fetcher = fetch) {
  const timeout = AbortSignal.timeout(config.requestTimeoutMs);
  const requestSignal = AbortSignal.any([signal, timeout]);
  const response = await fetcher(`${config.baseUrl.replace(/\/$/u, "")}/models`, {
    signal: requestSignal,
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${config.apiKey}`,
    },
  });
  if (!response.ok) {
    throw new Error(`OmniRoute /v1/models returned HTTP ${response.status}`);
  }
  const payload = await response.json();
  if (!Array.isArray(payload?.data)) {
    throw new Error("OmniRoute /v1/models response has no data array");
  }

  const models = [];
  const ids = new Set();
  for (const item of payload.data) {
    const model = modelToPi(item, config);
    if (!model || ids.has(model.id)) continue;
    ids.add(model.id);
    models.push(model);
  }
  if (models.length === 0) throw new Error("OmniRoute /v1/models returned no usable models");
  return models;
}

export function selectProviderIds(servers, target) {
  const enabled = servers.filter((server) => server.enabled === true);
  const normalizedTarget = typeof target === "string" ? target.trim() : "";
  if (!normalizedTarget) return enabled.map((server) => server.id);
  return enabled.some((server) => server.id === normalizedTarget) ? [normalizedTarget] : [];
}

export function createNativeProvider(server, providerFactory, api, fetcher = fetch) {
  const { id, config, state } = server;
  const provider = providerFactory({
    id,
    name: id,
    baseUrl: config.baseUrl,
    auth: {
      apiKey: {
        name: `${id} API key`,
        async resolve() {
          return config.apiKey
            ? { auth: { apiKey: config.apiKey }, source: "omniroute.json" }
            : undefined;
        },
      },
    },
    models: [],
    api,
  });

  return {
    ...provider,
    getModels: () => state.models,
    getAllModels: () => state.models,
    refreshModels: createRefreshHandler(config, state, fetcher),
  };
}

export function createRefreshHandler(config, state, fetcher = fetch) {
  return async function refreshModels(context) {
    if (context.signal.aborted) return;
    if (!context.allowNetwork) {
      if (state.models.length === 0) {
        await context.publish({
          persist: null,
          update: () => { state.models = []; },
        });
      }
      return;
    }

    try {
      const models = await fetchCatalog(config, context.signal, fetcher);
      if (context.signal.aborted) return;
      await context.publish({
        persist: config.persistCatalog ? { models, checkedAt: Date.now() } : null,
        update: () => { state.models = models; },
      });
    } catch (error) {
      if (context.signal.aborted) throw error;
      await context.publish({
        persist: null,
        update: () => { state.models = []; },
      });
      throw error;
    }
  };
}

// OmniRoute reports cache writes as `cache_creation_tokens`; Pi only reads `cache_write_tokens`.
// `cache_creation_in_prompt: false` means they are not counted in prompt_tokens yet.
export function mapCacheWriteUsage(line) {
  if (!line.startsWith("data:") || !line.includes('"cache_creation_tokens"')) return line;
  try {
    const chunk = JSON.parse(line.slice(5));
    const details = chunk.usage?.prompt_tokens_details;
    const written = details?.cache_creation_tokens;
    if (!(written > 0) || details.cache_write_tokens !== undefined) return line;
    details.cache_write_tokens = written;
    if (details.cache_creation_in_prompt === false) chunk.usage.prompt_tokens += written;
    return `data: ${JSON.stringify(chunk)}`;
  } catch {
    return line;
  }
}

export async function cacheUsageFetch(input, init, fetcher = fetch) {
  const response = await fetcher(input, init);
  if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) return response;
  let buffer = "";
  const body = response.body
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(new TransformStream({
      transform(text, controller) {
        const lines = (buffer + text).split("\n");
        buffer = lines.pop();
        if (lines.length) controller.enqueue(`${lines.map(mapCacheWriteUsage).join("\n")}\n`);
      },
      flush(controller) {
        if (buffer) controller.enqueue(mapCacheWriteUsage(buffer));
      },
    }))
    .pipeThrough(new TextEncoderStream());
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

export function withCacheUsage(api) {
  const wrap = (stream) => (model, context, options) =>
    stream(model, context, { ...options, fetch: (input, init) => cacheUsageFetch(input, init, options?.fetch) });
  return { ...api, stream: wrap(api.stream), streamSimple: wrap(api.streamSimple) };
}
