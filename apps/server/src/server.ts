import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import {
  Agent,
  BudgetExceededError,
  BudgetUsageUnavailableError,
  MonitoringRuntime,
  createOpenAIClient,
  OpenAIModelProvider,
  type AgentMemoryStore,
  type AgentModelProvider,
  type AgentRunCheckpoint,
  type AgentRunOptions,
  type InMemoryRuntimeEventStore,
  type MonitoringRuntimeEvent,
  type RunBudget,
} from "@agentflow/agents";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";
import {
  SqliteRunStore,
  serializeMemoryValue,
  validMemoryIdentifier,
  type ApprovalStatus,
  type StoredApprovalRequest,
  type StoredRun,
  type ToolDecision,
} from "./persistence/run-store.js";
import {
  PROVIDERS,
  isProviderId,
  listModels,
  providerForModel,
  publicProviders,
  validKey,
  type ModelProviderId,
} from "./providers/providers.js";
import {
  SystemCredentialStore,
  type CredentialStore,
} from "./providers/credential-store.js";
import { OrganizationService, handleOrganization } from "./organization/organization.js";
import { handleWorkspaceActions } from "./organization/workspace-actions.js";
import { MissionError, MissionService, handleMissions } from "./missions/missions.js";
import { handleFiles } from "./files/output.js";
import { updateAgent } from "./agents/agent-update.js";
import { handleAgentActions } from "./agents/agent-actions.js";
import { ChatService, handleChat } from "./chat/chat.js";
import { CollectiveService, handleCollective } from "./collective/collective.js";
import { KnowledgeService, handleKnowledge } from "./knowledge/knowledge.js";
import { WorkflowService, handleWorkflows } from "./workflows/workflows.js";
import { UsageService, handleUsage } from "./usage/usage.js";
import { installFileLog } from "./desktop/log.js";
import { SupervisionService, handleSupervision } from "./supervision/supervision.js";
import { ScheduleService, handleSchedules } from "./schedules/schedules.js";
import { LibraryService, handleLibrary } from "./library/library.js";
import { SimulationService, handleSimulation } from "./simulation/simulation.js";
import { EvolutionService, handleEvolution } from "./evolution/evolution.js";
import { MonitoringService, handleMonitoring } from "./monitoring/monitoring.js";
import { handleSetup } from "./providers/setup.js";
import { TwinService, handleTwin } from "./twin/twin.js";
import { EmmaService, handleEmma } from "./emma/emma.js";
import { handleSkillAdvice } from "./emma/skill-advisor.js";
import { avatarUrl, isAvatar } from "./agents/avatar.js";
import { handleExtensions, restoreTools, syncPersonas, withPersona } from "./extensions/extensions.js";
import { serveDashboard } from "./web/static.js";
import { MemoryTavilyKey, SearchService, SystemTavilyKey, handleSearch, type TavilyKey } from "./search/search.js";
import { FirecrawlService, handleFirecrawl } from "./extensions/firecrawl.js";
import { SkillCatalog, handleSkillCatalog } from "./library/skill-catalog.js";
import { handleTrash } from "./trash/trash.js";
import { handleBackup } from "./persistence/backup-http.js";

const MAX_BODY_BYTES = 131_072; // assez pour une compétence longue
const MAX_FINISHED_RUNS = 100;
const APPROVAL_TTL_MS = 15 * 60 * 1000;
export type { ModelProviderId } from "./providers/providers.js";
const DEFAULT_MODELS = Object.fromEntries(
  Object.entries(PROVIDERS).map(([id, provider]) => [id, provider.defaultModel]),
) as Record<ModelProviderId, string>;
export interface ModelProviderConfiguration {
  apiKey: string;
  provider: ModelProviderId;
  model: string;
}

type RunResult = StoredRun;

/** Credentials are isolated per provider; the optional vault persists them outside SQLite. */
export class ConfigurableOpenAIProvider implements AgentModelProvider {
  private readonly providers = new Map<ModelProviderId, AgentModelProvider>();
  private readonly keys = new Map<ModelProviderId, string>();
  private selectedProvider: ModelProviderId = "openai";
  private selectedModel: string = DEFAULT_MODELS.openai;
  private activeRuns = 0;
  /** Budget partagé par les agents d'une équipe créée par Emma. */
  guard?: { acquire(agent: Agent): Promise<() => void>; record(agent: Agent, tokens: number): void };

  constructor(
    initialKey?: string,
    private readonly createProvider: (
      key: string,
      provider: ModelProviderId,
    ) => AgentModelProvider = (key, provider) =>
      new OpenAIModelProvider(
        // OpenAI : URL laissée au SDK pour respecter OPENAI_BASE_URL.
        createOpenAIClient(key, provider === "openai" ? undefined : PROVIDERS[provider].baseUrl),
      ),
    initialSettings?: { provider?: ModelProviderId; model?: string },
    private readonly credentials?: CredentialStore,
  ) {
    this.selectedProvider = isProviderId(initialSettings?.provider)
      ? initialSettings.provider
      : providerForModel(initialSettings?.model ?? DEFAULT_MODELS.openai);
    this.selectedModel =
      initialSettings?.model?.trim() || DEFAULT_MODELS[this.selectedProvider];
    if (validKey(initialKey)) {
      this.providers.set(
        this.selectedProvider,
        this.createProvider(initialKey, this.selectedProvider),
      );
      this.keys.set(this.selectedProvider, initialKey);
    }
  }

  get name(): string {
    return this.selectedProvider;
  }
  get configured(): boolean {
    return this.hasProvider(this.selectedProvider);
  }
  get model(): string {
    return this.selectedModel;
  }

  publicConfiguration(): {
    configured: boolean;
    provider: ModelProviderId;
    model: string;
  } {
    return {
      configured: this.configured,
      provider: this.selectedProvider,
      model: this.selectedModel,
    };
  }

  restoreSelection(provider: ModelProviderId, model: string): void {
    this.selectedProvider = provider;
    this.selectedModel = model;
  }

  keyFor(provider: ModelProviderId): string | undefined {
    if (provider === "ollama") return "ollama";
    return this.keys.get(provider) ?? this.credentials?.get(provider);
  }

  hasProvider(provider: ModelProviderId): boolean {
    try {
      return this.providers.has(provider) || validKey(this.keyFor(provider));
    } catch {
      return false;
    }
  }

  configure(
    configuration: Omit<ModelProviderConfiguration, "apiKey"> & {
      apiKey?: string;
    },
  ): boolean {
    if (this.activeRuns > 0) return false;
    const apiKey = configuration.apiKey ?? this.keyFor(configuration.provider);
    if (!validKey(apiKey)) throw new Error("API key is required");
    const nextProvider = this.createProvider(apiKey, configuration.provider);
    if (configuration.apiKey !== undefined)
      this.credentials?.set(configuration.provider, apiKey);
    this.providers.set(configuration.provider, nextProvider);
    this.keys.set(configuration.provider, apiKey);
    this.selectedProvider = configuration.provider;
    this.selectedModel = configuration.model.trim();
    return true;
  }

  setKey(key: string): boolean {
    return this.configure({
      apiKey: key,
      provider: this.selectedProvider,
      model: this.selectedModel,
    });
  }

  removeKey(provider: ModelProviderId): boolean {
    if (this.activeRuns > 0) return false;
    this.credentials?.delete(provider);
    this.keys.delete(provider);
    this.providers.delete(provider);
    return true;
  }

  beginRun(): void {
    this.activeRuns += 1;
  }
  endRun(): void {
    this.activeRuns -= 1;
  }

  complete(
    options: Parameters<AgentModelProvider["complete"]>[0],
  ): ReturnType<AgentModelProvider["complete"]> {
    const configuredId = (options.agent as Agent & { providerId?: unknown })
      .providerId;
    const providerId = isProviderId(configuredId)
      ? configuredId
      : this.selectedProvider;
    let provider = this.providers.get(providerId);
    if (!provider) {
      let key: string | undefined;
      try {
        key = this.keyFor(providerId);
      } catch {
        return Promise.reject(new Error("Credential store unavailable"));
      }
      if (!validKey(key))
        return Promise.reject(new Error("Provider not configured"));
      provider = this.createProvider(key, providerId);
      this.providers.set(providerId, provider);
    }
    const call = () => Promise.resolve().then(() => {
      options.signal?.throwIfAborted();
      return provider.complete({ ...options, agent: withPersona(options.agent) });
    }).then((completion) => {
      this.guard?.record(options.agent, completion.usage?.total_tokens ??
        Math.ceil(JSON.stringify([options.history, completion.choices]).length / 4));
      return completion;
    });
    if (!this.guard) return call();
    return this.guard.acquire(options.agent).then((release) => call().finally(release));
  }
}

export function createMonitoringServer(
  providedRuntime?: MonitoringRuntime,
  options: {
    openAIConfig?: ConfigurableOpenAIProvider;
    store?: SqliteRunStore;
    modelFetch?: typeof fetch;
    filesDir?: string;
    outputDir?: string;
    dashboardDir?: string;
    tavilyKey?: TavilyKey;
    firecrawlKey?: TavilyKey;
  } = {},
) {
  const store = options.store ?? new SqliteRunStore();
  const organization = new OrganizationService(store.connection);
  const runtime = providedRuntime ?? createRuntime(undefined, store);
  const config =
    options.openAIConfig ??
    (runtime.provider instanceof ConfigurableOpenAIProvider
      ? runtime.provider
      : undefined);
  if (config && runtime.provider !== config)
    throw new Error("Le fournisseur configurable doit être celui du runtime.");
  const results = new Map<string, RunResult>();
  const finished = new Map<string, true>();
  let serverClosed = false;
  store.markInterrupted();
  const missions = new MissionService(store, runtime, {
    ready: () => !config || config.configured,
    begin: () => config?.beginRun(),
    end: () => config?.endRun(),
  }, Math.min(Math.max(Number(process.env.MISSION_CONCURRENCY) || 3, 1), 10));
  const chat = new ChatService(store, runtime, missions, {
    ready: () => !config || config.configured,
    begin: () => config?.beginRun(),
    end: () => config?.endRun(),
  });
  const collective = new CollectiveService(store, runtime, missions, {
    ready: () => !config || config.configured,
    begin: () => config?.beginRun(),
    end: () => config?.endRun(),
  });
  const simulation = new SimulationService(store, runtime, missions, {
    ready: () => !config || config.configured,
    begin: () => config?.beginRun(),
    end: () => config?.endRun(),
  });
  const evolution = new EvolutionService(store, runtime, missions, simulation, {
    ready: () => !config || config.configured,
    begin: () => config?.beginRun(),
    end: () => config?.endRun(),
  });
  const monitoring = new MonitoringService(store, runtime, missions, {
    ready: () => !config || config.configured,
    begin: () => config?.beginRun(),
    end: () => config?.endRun(),
  });
  const twin = new TwinService(store, runtime, missions, chat, monitoring, collective, {
    ready: () => !config || config.configured,
    begin: () => config?.beginRun(),
    end: () => config?.endRun(),
  });
  for (const approval of [
    ...store.expirePendingApprovals(),
    ...store.markExecutingApprovalsIndeterminate(),
  ]) {
    writeAudit(
      store,
      approval.status === "expired" ? "approval.expire" : "approval.reconcile",
      approval.id,
      approval.status,
      { runId: approval.runId, toolName: approval.toolName },
    );
  }
  const savedProvider = store.getProviderSettings();
  if (
    config &&
    savedProvider &&
    isProviderId(savedProvider.provider) &&
    typeof savedProvider.model === "string" &&
    savedProvider.model.trim()
  ) {
    config.restoreSelection(savedProvider.provider, savedProvider.model);
  }
  for (const saved of store.listAgents()) {
    if (!runtime.getAgent(saved.id)) {
      const agent = new Agent({
        name: saved.name,
        instructions: saved.instructions,
        model: saved.model,
      });
      if (isProviderId(saved.provider))
        Object.assign(agent, { providerId: saved.provider });
      runtime.registerAgent(saved.id, agent);
    }
  }
  const search = new SearchService(store, {
    keyFor: (provider) => config?.keyFor(provider),
    currentProvider: () =>
      config?.publicConfiguration().provider ??
      (isProviderId(runtime.provider.name) ? runtime.provider.name : "openai"),
    tavily: options.tavilyKey ?? new MemoryTavilyKey(),
    openaiModel: process.env.OPENAI_SEARCH_MODEL,
    fetcher: options.modelFetch,
  });
  const firecrawl = new FirecrawlService(store, options.firecrawlKey ?? new MemoryTavilyKey(), options.modelFetch);
  const toolOptions = {
    filesDir: options.filesDir ?? process.env.AGENT_FILES_DIR,
    outputDir: options.outputDir ?? process.env.AGENT_OUTPUT_DIR,
    search: (query: string) => search.search(query),
    scrape: (url: string) => firecrawl.read(url),
  };
  const usageSummary = new UsageService(store);
  const supervision = new SupervisionService(store);
  const workflows = new WorkflowService(store, missions);
  const knowledge = new KnowledgeService(store, collective, missions, toolOptions.filesDir);
  const schedules = new ScheduleService(store, missions, workflows);
  const library = new LibraryService(store, missions);
  const skillCatalog = new SkillCatalog(store, library, options.modelFetch);
  restoreTools(store, runtime, toolOptions);
  syncPersonas(store, runtime);
  const emma = new EmmaService(store, runtime, library, organization, twin, toolOptions, {
    selection: () => {
      const current = config?.publicConfiguration();
      return { provider: current?.provider ?? "openai", model: current?.model || PROVIDERS.openai.defaultModel };
    },
    hasProvider: (provider) => !!config && config.hasProvider(provider),
    begin: () => config?.beginRun(),
    end: () => config?.endRun(),
  });
  emma.restore();
  if (config) config.guard = emma.guard;
  const unsubscribe = runtime.eventStore.subscribe((event) => {
    try {
      store.appendEvent(safeEvent(event));
    } catch {
      console.error("Événement non enregistré.");
    }
  });
  const approvalWaiters = new Map<string, (approved: boolean) => void>();

  const finish = (result: RunResult, messages?: unknown[]): void => {
    results.set(result.runId, result);
    finished.set(result.runId, true);
    if (finished.size > MAX_FINISHED_RUNS) {
      const oldest = finished.keys().next().value;
      if (oldest !== undefined) {
        finished.delete(oldest);
        results.delete(oldest);
      }
    }
    config?.endRun();
    if (!serverClosed) {
      try {
        if (result.status === "completed" && messages)
          store.saveCompletedRun(result, messages);
        else if (messages) store.saveRunWithPartialTranscript(result, messages);
        else store.saveRun(result);
      } catch {
        console.error("Historique ou résultat non enregistré.");
        // A missing transcript must not prevent recording the final run status.
        try {
          store.saveRun(result);
        } catch {
          console.error("Exécution non enregistrée.");
        }
      }
    }
  };

  const launch = (
    runId: string,
    runOptions: Omit<
      AgentRunOptions,
      | "runId"
      | "onCheckpoint"
      | "onHistory"
      | "authorizeToolCall"
      | "onToolSettled"
    >,
    resumedApprovalId?: string,
  ): void => {
    results.set(runId, { runId, status: "running" });
    config?.beginRun();
    let historyAvailable = true;
    void runtime
      .run({
        ...runOptions,
        runId,
        onBeforeModelRequest: () => store.markCheckpointUnsafe(runId),
        onBeforeToolCall: () => store.markCheckpointUnsafe(runId),
        authorizeToolCall: async ({
          toolCall,
          agentId,
          arguments: args,
          messages,
          contextVariables,
          remainingTurns,
          budget,
          budgetConsumption,
          signal,
        }) => {
          const ownerAgentId = agentId ?? runOptions.agentId;
          const configuredDecision = store.getToolDecision(
            ownerAgentId,
            toolCall.function.name,
          );
          const decision = configuredDecision;
          if (decision === "allow") {
            writeAudit(
              store,
              "tool.authorize",
              `${runId}:${toolCall.id}`,
              "allowed",
              { agentId: ownerAgentId, toolName: toolCall.function.name },
            );
            return true;
          }
          if (decision !== "approval_required") {
            writeAudit(
              store,
              "tool.authorize",
              `${runId}:${toolCall.id}`,
              "denied",
              {
                agentId: ownerAgentId,
                toolName: toolCall.function.name,
                reason: decision ? "policy" : "no-rule",
              },
            );
            return false;
          }

          let approval = store.getApprovalForToolCall(runId, toolCall.id);
          if (!approval) {
            const createdAt = new Date();
            approval = {
              id: crypto.randomUUID(),
              runId,
              agentId: ownerAgentId,
              toolCallId: toolCall.id,
              toolName: toolCall.function.name,
              arguments: args,
              status: "pending",
              continuation: {
                messages,
                contextVariables,
                remainingTurns,
                budget,
                budgetConsumption,
                modelOverride: runOptions.modelOverride,
              },
              createdAt: createdAt.toISOString(),
              expiresAt: new Date(
                createdAt.getTime() + APPROVAL_TTL_MS,
              ).toISOString(),
            };
            store.createApprovalRequest(approval);
            results.set(runId, { runId, status: "waiting_approval" });
            writeAudit(store, "approval.request", approval.id, "pending", {
              runId,
              agentId: ownerAgentId,
              toolName: approval.toolName,
            });
          }
          if (approval.status !== "pending")
            return (
              approval.status === "executing" &&
              approval.id === resumedApprovalId
            );
          if (serverClosed) return false;

          const approved = await new Promise<boolean>((resolve) => {
            const settle = (value: boolean) => {
              clearTimeout(timeout);
              signal.removeEventListener("abort", onAbort);
              approvalWaiters.delete(approval!.id);
              results.set(runId, { runId, status: "running" });
              resolve(value);
            };
            const onAbort = () => {
              const cancelled = store.transitionApproval(
                approval!.id,
                "pending",
                "cancelled",
              );
              if (cancelled)
                writeAudit(
                  store,
                  "approval.cancel",
                  approval!.id,
                  "cancelled",
                  { runId, toolName: approval!.toolName },
                );
              settle(false);
            };
            const timeout = setTimeout(
              () => {
                const expired = store.transitionApproval(
                  approval!.id,
                  "pending",
                  "expired",
                );
                if (expired)
                  writeAudit(
                    store,
                    "approval.expire",
                    approval!.id,
                    "expired",
                    { runId, toolName: approval!.toolName },
                  );
                settle(false);
              },
              Math.max(0, Date.parse(approval!.expiresAt) - Date.now()),
            );
            approvalWaiters.set(approval!.id, settle);
            signal.addEventListener("abort", onAbort, { once: true });
            if (signal.aborted) onAbort();
          });
          return approved;
        },
        onHistory: (messages) => {
          if (!historyAvailable || serverClosed) return;
          try {
            store.savePartialTranscript(runId, messages);
          } catch {
            historyAvailable = false;
            console.error("Historique partiel non enregistré.");
          }
        },
        onToolSettled: ({ toolCall }) => {
          const approval = resumedApprovalId
            ? store.getApprovalRequest(resumedApprovalId)
            : store.getApprovalForToolCall(runId, toolCall.id);
          if (
            approval?.status === "executing" &&
            store.transitionApproval(approval.id, "executing", "completed")
          ) {
            writeAudit(store, "approval.execute", approval.id, "completed", {
              runId,
              toolName: approval.toolName,
            });
          }
        },
        onCheckpoint: (checkpoint) => store.saveCheckpoint(runId, checkpoint),
      })
      .then(
        (result) => {
          const last: unknown = result.messages.at(-1);
          const output =
            result.status === "completed" &&
            isRecord(last) &&
            last.role === "assistant" &&
            typeof last.content === "string" &&
            (!Array.isArray(last.tool_calls) || last.tool_calls.length === 0)
              ? last.content
              : undefined;
          finish(
            {
              runId,
              status: result.status,
              ...(output === undefined ? {} : { output }),
            },
            [...runOptions.messages, ...result.messages],
          );
        },
        (error: unknown) => {
          finish({
            runId,
            status: "failed",
            error: safeError(error),
            ...(error instanceof BudgetExceededError
              ? { limit: error.limit }
              : {}),
          });
        },
      );
  };

  const server = createServer(async (request, response) => {
    setCommonHeaders(response);
    const host = request.headers.host ?? "";
    const origin = request.headers.origin;
    if (
      !/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host) ||
      (origin && origin !== `http://${host}`) ||
      request.headers["sec-fetch-site"] === "cross-site"
    ) {
      sendJson(response, 403, { error: "Origine ou hôte interdit." });
      return;
    }
    const url = new URL(request.url ?? "/", "http://localhost");
    if (
      options.dashboardDir &&
      !url.pathname.startsWith("/api/") &&
      (request.method === "GET" || request.method === "HEAD")
    ) {
      await serveDashboard(
        options.dashboardDir,
        url.pathname,
        response,
        request.method === "HEAD",
      );
      return;
    }

    if (request.method === "OPTIONS") {
      response.writeHead(204).end();
      return;
    }

    if (handleBackup(request, response, url.pathname, store)) return;
    if (await handleFirecrawl(request, response, url.pathname, firecrawl, { readJson, send: sendJson })) return;
    if (await handleSkillCatalog(request, response, url.pathname, skillCatalog, { readJson, send: sendJson })) return;
    if (await handleSkillAdvice(request, response, url.pathname, {
      emma, runtime, catalog: skillCatalog,
      agent: (id) => store.listAgents().find((item) => item.id === id),
      selection: () => {
        const current = config?.publicConfiguration();
        return { provider: current?.provider ?? "openai", model: current?.model || PROVIDERS.openai.defaultModel };
      },
      begin: () => config?.beginRun(), end: () => config?.endRun(),
    }, { send: sendJson })) return;
    if (await handleEmma(request, response, url, emma, { readJson, send: sendJson, changed: () => syncPersonas(store, runtime) })) return;
    if (await handleTwin(request, response, url, twin, { readJson, send: sendJson })) return;
    if (await handleMonitoring(request, response, url.pathname, monitoring, { readJson, send: sendJson })) return;
    if (await handleEvolution(request, response, url.pathname, evolution, { readJson, send: sendJson })) return;
    if (await handleSimulation(request, response, url.pathname, simulation, { readJson, send: sendJson })) return;
    if (await handleSupervision(request, response, url, supervision, { send: sendJson })) return;
    if (await handleSchedules(request, response, url.pathname, schedules, { readJson, send: sendJson })) return;
    if (await handleLibrary(request, response, url, library, {
      readJson, send: sendJson, changed: () => syncPersonas(store, runtime),
    })) return;
    if (await handleUsage(request, response, url, usageSummary, { readJson, send: sendJson })) return;
    if (await handleWorkflows(request, response, url.pathname, workflows, { readJson, send: sendJson })) return;
    if (await handleKnowledge(request, response, url, knowledge, { readJson, send: sendJson })) return;
    if (await handleCollective(request, response, url, collective, { readJson, send: sendJson })) return;
    if (await handleChat(request, response, url.pathname, chat, { readJson, send: sendJson })) return;
    if (await handleFiles(request, response, url, toolOptions.outputDir, missions, { send: sendJson })) return;
    if (await handleMissions(request, response, url.pathname, missions, { readJson, send: sendJson })) return;

    if (await handleSearch(request, response, url.pathname, search, { readJson, send: sendJson })) return;

    if (await handleTrash(request.method ?? "GET", url.pathname, response, store, (item) => {
      const saved = store.listAgents().find((agent) => agent.id === item.id);
      if (item.kind === "agent" && saved) {
        const agent = new Agent({ name: saved.name, instructions: saved.instructions, model: saved.model });
        if (isProviderId(saved.provider)) Object.assign(agent, { providerId: saved.provider });
        runtime.registerAgent(saved.id, agent);
        restoreTools(store, runtime, toolOptions);
        emma.restore();
      }
      syncPersonas(store, runtime);
    }, sendJson, (agentId, ids) => { library.setSkills(agentId, ids); })) return;

    if (await handleAgentActions(request.method ?? "GET", url.pathname, response, store, runtime, (copy) => {
      const agent = new Agent({ name: copy.name, instructions: copy.instructions, model: copy.model });
      if (isProviderId(copy.provider)) Object.assign(agent, { providerId: copy.provider });
      runtime.registerAgent(copy.id, agent);
      restoreTools(store, runtime, toolOptions);
      emma.restore();
      syncPersonas(store, runtime);
    }, () => syncPersonas(store, runtime), { readJson: () => readJson(request, response), send: sendJson })) return;

    if (await handleWorkspaceActions(request.method ?? "GET", url.pathname, response, store, (copies) => {
      for (const copy of copies) {
        const agent = new Agent({ name: copy.name, instructions: copy.instructions, model: copy.model });
        if (isProviderId(copy.provider)) Object.assign(agent, { providerId: copy.provider });
        runtime.registerAgent(copy.id, agent);
      }
      restoreTools(store, runtime, toolOptions);
      syncPersonas(store, runtime);
    }, sendJson)) return;

    if (await handleExtensions(request, response, url, {
      store,
      runtime,
      tools: toolOptions,
      readJson,
      send: sendJson,
    })) return;

    // le profil a pu changer : on le relit après la réponse
    if (url.pathname.startsWith("/api/workspaces/") && request.method !== "GET") {
      response.once("finish", () => syncPersonas(store, runtime));
    }

    if (
      await handleOrganization(request, response, url.pathname, organization, {
        readJson,
        send: sendJson,
        statusOf: (agentId) => runtime.getAgent(agentId)?.status ?? "idle",
      })
    )
      return;

    if (request.method === "GET" && url.pathname === "/api/health") {
      sendJson(response, 200, {
        status: "ok",
        provider: runtime.provider.name,
      });
      return;
    }

    if (
      url.pathname === "/api/memory" &&
      ["GET", "PUT", "DELETE"].includes(request.method ?? "")
    ) {
      const scope = url.searchParams.get("scope") ?? "";
      const key = url.searchParams.get("key") ?? "";
      if (
        !validMemoryIdentifier(scope) ||
        !validMemoryIdentifier(key) ||
        url.searchParams.getAll("scope").length !== 1 ||
        url.searchParams.getAll("key").length !== 1
      ) {
        sendJson(response, 400, { error: "Portée ou clé mémoire invalide." });
        return;
      }
      if (request.method === "GET") {
        try {
          const value = await runtime.memory.get(scope, key);
          if (value === undefined)
            sendJson(response, 404, { error: "Entrée mémoire introuvable." });
          else sendJson(response, 200, { scope, key, value });
        } catch {
          sendJson(response, 503, { error: "Mémoire indisponible." });
        }
        return;
      }
      if (
        !/^application\/json\s*(?:;|$)/i.test(
          request.headers["content-type"] ?? "",
        )
      ) {
        sendJson(response, 415, {
          error: "Le type de contenu doit être application/json.",
        });
        return;
      }
      if (request.method === "DELETE") {
        try {
          await runtime.memory.delete(scope, key);
          response.writeHead(204).end();
        } catch {
          sendJson(response, 503, {
            error: "Suppression de la mémoire impossible.",
          });
        }
        return;
      }
      const body = await readJson(request, response);
      if (!body) return;
      try {
        if (!Object.hasOwn(body, "value") || Object.keys(body).length !== 1)
          throw new Error("Invalid memory body");
        serializeMemoryValue(body.value);
      } catch {
        sendJson(response, 400, {
          error: "Valeur mémoire invalide ou trop volumineuse.",
        });
        return;
      }
      try {
        await runtime.memory.set(scope, key, body.value);
        sendJson(response, 200, { scope, key });
      } catch {
        sendJson(response, 503, {
          error: "Enregistrement de la mémoire impossible.",
        });
      }
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/providers") {
      sendJson(
        response,
        200,
        publicProviders().map((provider) => ({
          ...provider,
          configured: config?.hasProvider(provider.id) ?? false,
        })),
      );
      return;
    }

    if (await handleSetup(request, response, url.pathname, {
      readJson,
      send: sendJson,
      fetcher: options.modelFetch,
    })) return;

    if (request.method === "POST" && url.pathname === "/api/config/models") {
      if (
        !/^application\/json\s*(?:;|$)/i.test(
          request.headers["content-type"] ?? "",
        )
      ) {
        sendJson(response, 415, {
          error: "Le type de contenu doit être application/json.",
        });
        return;
      }
      const body = await readJson(request, response);
      if (!body) return;
      if (!isProviderId(body.provider)) {
        sendJson(response, 400, {
          error: "Choisissez un fournisseur et fournissez sa clé API.",
        });
        return;
      }
      try {
        const apiKey = body.apiKey ?? config?.keyFor(body.provider);
        if (!validKey(apiKey)) {
          sendJson(response, 400, {
            error: "Choisissez un fournisseur et fournissez sa clé API.",
          });
          return;
        }
        const models = await listModels(
          body.provider,
          apiKey,
          options.modelFetch,
        );
        sendJson(response, 200, { models });
      } catch {
        sendJson(response, 502, {
          error:
            "Liste des modèles indisponible. Vérifiez la clé et réessayez.",
        });
      }
      return;
    }

    if (
      config &&
      (url.pathname === "/api/config/openai-key" ||
        url.pathname === "/api/config/model-provider")
    ) {
      if (request.method === "GET") {
        sendJson(response, 200, config.publicConfiguration());
        return;
      }
      if (request.method === "POST") {
        if (
          !/^application\/json\s*(?:;|$)/i.test(
            request.headers["content-type"] ?? "",
          )
        ) {
          sendJson(response, 415, {
            error: "Le type de contenu doit être application/json.",
          });
          return;
        }
        const body = await readJson(request, response);
        if (!body) return;
        if (body.provider !== undefined && !isProviderId(body.provider)) {
          sendJson(response, 400, {
            error: "Le fournisseur, la clé ou le modèle est invalide.",
          });
          return;
        }
        const fallbackProvider =
          url.pathname === "/api/config/openai-key"
            ? "openai"
            : config.publicConfiguration().provider;
        const requestedProvider = isProviderId(body.provider)
          ? body.provider
          : undefined;
        const model =
          body.model ?? DEFAULT_MODELS[requestedProvider ?? fallbackProvider];
        const provider =
          requestedProvider ??
          (typeof model === "string"
            ? providerForModel(model, fallbackProvider)
            : fallbackProvider);
        if (
          (body.apiKey !== undefined && !validKey(body.apiKey)) ||
          !isProviderId(provider) ||
          typeof model !== "string" ||
          !/^[\x21-\x7e]{1,120}$/.test(model.trim())
        ) {
          sendJson(response, 400, {
            error: "Le fournisseur, la clé ou le modèle est invalide.",
          });
          return;
        }
        try {
          if (
            !config.configure({
              ...(body.apiKey === undefined
                ? {}
                : { apiKey: body.apiKey as string }),
              provider,
              model: model.trim(),
            })
          ) {
            sendJson(response, 409, {
              error: "La clé ne peut pas être modifiée pendant une exécution.",
            });
            return;
          }
          store.saveProviderSettings({ provider, model: model.trim() });
        } catch {
          sendJson(response, 400, {
            error:
              "Impossible de configurer le fournisseur ou son coffre de clés.",
          });
          return;
        }
        sendJson(response, 200, { configured: true });
        return;
      }
      if (request.method === "DELETE") {
        const provider = url.searchParams.get("provider");
        if (!isProviderId(provider)) {
          sendJson(response, 400, { error: "Fournisseur invalide." });
          return;
        }
        try {
          if (!config.removeKey(provider)) {
            sendJson(response, 409, {
              error: "La clé ne peut pas être supprimée pendant une exécution.",
            });
            return;
          }
          sendJson(response, 200, { configured: false });
        } catch {
          sendJson(response, 503, {
            error: "Suppression de la clé impossible.",
          });
        }
        return;
      }
    }

    if (request.method === "GET" && url.pathname === "/api/agents") {
      const avatars = new Map(store.listAgents().map((saved) => [saved.id, saved.avatar]));
      sendJson(
        response,
        200,
        runtime.listAgents().map(({ id, agent, status, updatedAt }) => ({
          id,
          name: agent.name,
          avatarUrl: avatarUrl(isAvatar(avatars.get(id)) ? avatars.get(id)! : id),
          model: agent.model,
          provider:
            (agent as Agent & { providerId?: ModelProviderId }).providerId ??
            config?.name,
          status,
          updatedAt,
        })),
      );
      return;
    }

    const agentUpdate = url.pathname.match(/^\/api\/agents\/([\w-]+)$/);
    if (agentUpdate && request.method === "GET") {
      const saved = store.listAgents().find((agent) => agent.id === agentUpdate[1]);
      if (!saved) sendJson(response, 404, { error: "Agent introuvable." });
      else sendJson(response, 200, { id: saved.id, name: saved.name, instructions: saved.instructions, model: saved.model });
      return;
    }
    if (agentUpdate && request.method === "PATCH") {
      if (!/^application\/json\s*(?:;|$)/i.test(request.headers["content-type"] ?? "")) {
        sendJson(response, 415, { error: "Le type de contenu doit être application/json." });
        return;
      }
      const body = await readJson(request, response);
      if (!body) return;
      try {
        const { avatar, ...updated } = updateAgent(store, runtime, evolution, agentUpdate[1], body);
        sendJson(response, 200, { ...updated, avatarUrl: avatarUrl(avatar) });
      } catch (error) {
        if (error instanceof MissionError) sendJson(response, error.status, { error: error.message });
        else sendJson(response, 503, { error: "Modification de l’agent impossible." });
      }
      return;
    }

    const agentPermissions = url.pathname.match(
      /^\/api\/agents\/([a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12})\/permissions$/i,
    );
    if (agentPermissions && ["GET", "PUT"].includes(request.method ?? "")) {
      const agentId = agentPermissions[1];
      const entry = runtime.getAgent(agentId);
      if (!entry) {
        sendJson(response, 404, { error: "Agent introuvable." });
        return;
      }
      if (request.method === "GET") {
        try {
          const policies = store.getToolPolicies(agentId);
          const byName = new Map(
            policies.map((policy) => [policy.toolName, policy]),
          );
          sendJson(response, 200, {
            agentId,
            tools: entry.agent.functions.map((tool) => ({
              toolName: tool.name,
              decision: byName.get(tool.name)?.decision ?? "deny",
              updatedAt: byName.get(tool.name)?.updatedAt,
            })),
          });
        } catch {
          sendJson(response, 503, { error: "Permissions indisponibles." });
        }
        return;
      }
      if (
        !/^application\/json\s*(?:;|$)/i.test(
          request.headers["content-type"] ?? "",
        )
      ) {
        sendJson(response, 415, {
          error: "Le type de contenu doit être application/json.",
        });
        return;
      }
      const body = await readJson(request, response);
      if (!body) return;
      const toolNames = new Set(entry.agent.functions.map((tool) => tool.name));
      const decisions = new Set<ToolDecision>([
        "allow",
        "approval_required",
        "deny",
      ]);
      if (
        !Array.isArray(body.tools) ||
        body.tools.length !== entry.agent.functions.length ||
        !body.tools.every(
          (item: unknown) =>
            isRecord(item) &&
            typeof item.toolName === "string" &&
            toolNames.has(item.toolName) &&
            decisions.has(item.decision as ToolDecision),
        ) ||
        new Set(body.tools.map((item: { toolName: string }) => item.toolName))
          .size !== body.tools.length
      ) {
        sendJson(response, 400, {
          error:
            "Chaque outil de l’agent doit avoir une décision valide unique.",
        });
        return;
      }
      try {
        const policies = body.tools as Array<{
          toolName: string;
          decision: ToolDecision;
        }>;
        store.replaceToolPolicies(agentId, policies);
        writeAudit(store, "permissions.update", agentId, "updated", {
          tools: policies.map(({ toolName, decision }) => ({
            toolName,
            decision,
          })),
        });
        sendJson(response, 200, { agentId, tools: policies });
      } catch {
        sendJson(response, 503, {
          error: "Enregistrement des permissions impossible.",
        });
      }
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/approvals") {
      const requestedStatus = url.searchParams.get("status") ?? "pending";
      const allowedStatuses = new Set<ApprovalStatus>([
        "pending",
        "approved",
        "rejected",
        "expired",
        "cancelled",
        "executing",
        "completed",
        "indeterminate",
      ]);
      if (
        !allowedStatuses.has(requestedStatus as ApprovalStatus) ||
        url.searchParams.getAll("status").length > 1
      ) {
        sendJson(response, 400, { error: "Statut d’approbation invalide." });
        return;
      }
      try {
        for (const expired of store.expirePendingApprovals()) {
          writeAudit(store, "approval.expire", expired.id, "expired", {
            runId: expired.runId,
            toolName: expired.toolName,
          });
          approvalWaiters.get(expired.id)?.(false);
        }
        sendJson(response, 200, {
          approvals: store
            .listApprovalRequests(requestedStatus as ApprovalStatus)
            .map(publicApproval),
        });
      } catch {
        sendJson(response, 503, {
          error: "Demandes d’approbation indisponibles.",
        });
      }
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/audit") {
      const rawLimit = Number(url.searchParams.get("limit") ?? 100);
      if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 500) {
        sendJson(response, 400, { error: "Limite de journal invalide." });
        return;
      }
      try {
        sendJson(response, 200, { entries: store.listAuditEntries(rawLimit) });
      } catch {
        sendJson(response, 503, { error: "Journal d’audit indisponible." });
      }
      return;
    }

    const approvalAction = url.pathname.match(
      /^\/api\/approvals\/([a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12})\/(approve|reject)$/i,
    );
    if (request.method === "POST" && approvalAction) {
      const [, approvalId, action] = approvalAction;
      let approval: StoredApprovalRequest | undefined;
      try {
        approval = store.getApprovalRequest(approvalId);
      } catch {
        sendJson(response, 503, {
          error: "Demande d’approbation indisponible.",
        });
        return;
      }
      if (!approval) {
        sendJson(response, 404, {
          error: "Demande d’approbation introuvable.",
        });
        return;
      }
      if (approval.status !== "pending") {
        sendJson(response, 409, {
          error:
            "Cette demande a déjà été traitée ou ne peut plus être exécutée.",
        });
        return;
      }
      if (Date.parse(approval.expiresAt) <= Date.now()) {
        store.transitionApproval(approvalId, "pending", "expired");
        writeAudit(store, "approval.expire", approvalId, "expired", {
          runId: approval.runId,
          toolName: approval.toolName,
        });
        approvalWaiters.get(approvalId)?.(false);
        sendJson(response, 409, { error: "Cette demande a expiré." });
        return;
      }
      if (
        action === "approve" &&
        store.getToolDecision(approval.agentId, approval.toolName) !==
          "approval_required"
      ) {
        store.transitionApproval(approvalId, "pending", "cancelled");
        writeAudit(store, "approval.cancel", approvalId, "cancelled", {
          reason: "policy-changed",
          agentId: approval.agentId,
          toolName: approval.toolName,
        });
        approvalWaiters.get(approvalId)?.(false);
        sendJson(response, 409, {
          error:
            "La permission a changé; cette demande ne peut plus être approuvée.",
        });
        return;
      }
      if (
        !approvalWaiters.has(approvalId) &&
        !hasSinglePendingToolCall(approval)
      ) {
        sendJson(response, 409, {
          error:
            "Cette continuation contient plusieurs appels d’outils ou est invalide; reprise automatique impossible.",
        });
        return;
      }
      const decision = action === "approve" ? "approved" : "rejected";
      if (!store.transitionApproval(approvalId, "pending", decision)) {
        sendJson(response, 409, { error: "Cette demande a déjà été traitée." });
        return;
      }
      writeAudit(store, `approval.${action}`, approvalId, decision, {
        runId: approval.runId,
        agentId: approval.agentId,
        toolName: approval.toolName,
      });
      const waiter = approvalWaiters.get(approvalId);
      if (waiter) {
        if (action === "approve")
          store.transitionApproval(approvalId, "approved", "executing");
        waiter(action === "approve");
        sendJson(response, 202, {
          approvalId,
          status: action === "approve" ? "executing" : "rejected",
        });
        return;
      }
      const continuation = approval.continuation;
      const remainingTurns = continuation.remainingTurns;
      const registered = runtime.getAgent(approval.agentId);
      const tool = registered?.agent.functions.find(
        (item) => item.name === approval.toolName,
      );
      if (
        !registered ||
        !tool ||
        !Number.isInteger(remainingTurns) ||
        (remainingTurns as number) < 1 ||
        !Array.isArray(continuation.messages) ||
        !isRecord(continuation.contextVariables)
      ) {
        store.transitionApproval(approvalId, decision, "indeterminate");
        writeAudit(store, "approval.resume", approvalId, "indeterminate", {
          reason: "continuation-unavailable",
        });
        sendJson(response, 409, {
          error: "La continuation n’est plus disponible après redémarrage.",
        });
        return;
      }
      const runId = crypto.randomUUID();
      try {
        store.saveRunWithPartialTranscript(
          { runId, status: "running" },
          continuation.messages,
        );
        if (action === "approve")
          store.transitionApproval(approvalId, "approved", "executing");
      } catch {
        sendJson(response, 503, { error: "Reprise de la demande impossible." });
        return;
      }
      launch(
        runId,
        {
          agentId: approval.agentId,
          messages: continuation.messages as AgentRunOptions["messages"],
          contextVariables: continuation.contextVariables,
          maxTurns: remainingTurns as number,
          budget: isRecord(continuation.budget)
            ? (continuation.budget as RunBudget)
            : undefined,
          budgetConsumption: isRecord(continuation.budgetConsumption)
            ? (continuation.budgetConsumption as unknown as AgentRunOptions["budgetConsumption"])
            : undefined,
          modelOverride:
            typeof continuation.modelOverride === "string"
              ? continuation.modelOverride
              : undefined,
          ...(action === "approve"
            ? {
                resumeApprovedTool: {
                  id: approval.toolCallId,
                  function: {
                    name: approval.toolName,
                    arguments: JSON.stringify(approval.arguments),
                  },
                },
              }
            : {
                resumeRejectedTool: {
                  toolCallId: approval.toolCallId,
                  toolName: approval.toolName,
                },
              }),
        },
        approvalId,
      );
      sendJson(response, 202, {
        approvalId,
        runId,
        status: action === "approve" ? "approved" : "rejected",
      });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/agents") {
      const body = await readJson(request, response);
      if (!body) return;
      const { name, instructions, model, provider, avatar } = body;
      if (
        typeof name !== "string" ||
        name.trim().length < 1 ||
        name.length > 80
      ) {
        sendJson(response, 400, {
          error: "Le nom doit contenir entre 1 et 80 caractères.",
        });
        return;
      }
      if (
        typeof instructions !== "string" ||
        instructions.trim().length < 1 ||
        instructions.length > 8_000
      ) {
        sendJson(response, 400, {
          error:
            "Les instructions doivent contenir entre 1 et 8 000 caractères.",
        });
        return;
      }
      if (
        model !== undefined &&
        (typeof model !== "string" || model.length > 120)
      ) {
        sendJson(response, 400, { error: "Le modèle est invalide." });
        return;
      }
      if (provider !== undefined && !isProviderId(provider)) {
        sendJson(response, 400, { error: "Le fournisseur est invalide." });
        return;
      }
      if (avatar !== undefined && !isAvatar(avatar)) {
        sendJson(response, 400, {
          error: "L’avatar est une graine (lettres, chiffres, - ou _) ou un numéro de 1 à 59.",
        });
        return;
      }
      const id = crypto.randomUUID();
      const selectedProvider =
        provider ??
        (typeof model === "string"
          ? providerForModel(
              model,
              config?.publicConfiguration().provider ?? "openai",
            )
          : config?.publicConfiguration().provider);
      const agent = new Agent({
        name: name.trim(),
        instructions: instructions.trim(),
        model:
          model ??
          (config && selectedProvider === config.name
            ? config.model
            : isProviderId(selectedProvider)
              ? DEFAULT_MODELS[selectedProvider]
              : undefined),
      });
      if (isProviderId(selectedProvider))
        Object.assign(agent, { providerId: selectedProvider });
      try {
        store.saveAgent({
          id,
          name: agent.name,
          instructions: instructions.trim(),
          model: agent.model,
          ...(avatar === undefined ? {} : { avatar }),
          ...(isProviderId(selectedProvider)
            ? { provider: selectedProvider }
            : {}),
        });
      } catch {
        sendJson(response, 503, {
          error: "Enregistrement de l’agent impossible.",
        });
        return;
      }
      const entry = runtime.registerAgent(id, agent);
      sendJson(response, 201, {
        id: entry.id,
        name: entry.agent.name,
        avatarUrl: avatarUrl(avatar ?? id),
        model: entry.agent.model,
        provider: selectedProvider,
        status: entry.status,
      });
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/events") {
      const limitValue = Number(url.searchParams.get("limit") ?? 100);
      const limit = Number.isFinite(limitValue)
        ? Math.min(Math.max(1, Math.floor(limitValue)), 500)
        : 100;
      try {
        sendJson(
          response,
          200,
          store.listEvents(url.searchParams.get("runId") ?? undefined, limit),
        );
      } catch {
        sendJson(response, 503, {
          error: "Historique des événements indisponible.",
        });
      }
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/events/stream") {
      openEventStream(response, runtime.eventStore);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/runs") {
      const body = await readJson(request, response);
      if (!body) return;
      const { agentId, prompt, maxTurns } = body;
      if (typeof agentId !== "string" || !runtime.getAgent(agentId)) {
        sendJson(response, 404, { error: "Agent introuvable." });
        return;
      }
      if (
        typeof prompt !== "string" ||
        !prompt.trim() ||
        prompt.length > 8_000
      ) {
        sendJson(response, 400, {
          error: "Le message doit contenir entre 1 et 8 000 caractères.",
        });
        return;
      }
      const budget = parseRunBudget(body.budget);
      if (body.budget !== undefined && budget === null) {
        sendJson(response, 400, {
          error: "Le budget d’exécution est invalide.",
        });
        return;
      }
      const agentProvider = (
        runtime.getAgent(agentId)?.agent as
          | (Agent & { providerId?: unknown })
          | undefined
      )?.providerId;
      if (
        config &&
        !(isProviderId(agentProvider)
          ? config.hasProvider(agentProvider)
          : config.configured)
      ) {
        sendJson(response, 503, {
          error:
            "Configurez une clé de fournisseur avant de lancer une exécution.",
        });
        return;
      }
      const runId = crypto.randomUUID();
      const messages: AgentRunOptions["messages"] = [
        { role: "user", content: prompt.trim() },
      ];
      const boundedMaxTurns =
        typeof maxTurns === "number" && Number.isFinite(maxTurns)
          ? Math.min(Math.max(1, Math.floor(maxTurns)), 12)
          : 8;
      try {
        store.saveRunWithPartialTranscript(
          { runId, status: "running" },
          messages,
        );
      } catch {
        sendJson(response, 503, {
          error: "Enregistrement de l’exécution impossible.",
        });
        return;
      }
      launch(runId, {
        agentId,
        messages,
        maxTurns: boundedMaxTurns,
        ...(budget ? { budget } : {}),
      });
      sendJson(response, 202, { runId, status: "running" });
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/runs") {
      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit === null ? 50 : Number(rawLimit);
      const before = url.searchParams.get("before") ?? undefined;
      if (
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 100 ||
        (before !== undefined &&
          !/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(
            before,
          ))
      ) {
        sendJson(response, 400, {
          error: "Paramètres de pagination invalides.",
        });
        return;
      }
      try {
        const page = store.listRuns(limit + 1, before);
        const hasMore = page.length > limit;
        const runs = page
          .slice(0, limit)
          .map((run) =>
            run.status === "running" &&
            runtime.getRunStatus(run.runId) === "paused"
              ? { ...run, status: "paused" as const }
              : run,
          );
        sendJson(response, 200, {
          runs,
          nextCursor: hasMore ? runs.at(-1)?.runId : null,
        });
      } catch {
        sendJson(response, 503, {
          error: "Historique des exécutions indisponible.",
        });
      }
      return;
    }

    const recovery = url.pathname.match(
      /^\/api\/runs\/([a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12})\/recover$/i,
    );
    if (request.method === "POST" && recovery) {
      let original: RunResult | undefined;
      let checkpoint: AgentRunCheckpoint | undefined;
      try {
        original = results.get(recovery[1]) ?? store.getRun(recovery[1]);
        checkpoint = store.getCheckpoint(recovery[1]);
      } catch {
        sendJson(response, 503, { error: "Checkpoint indisponible." });
        return;
      }
      if (!original) {
        sendJson(response, 404, { error: "Exécution introuvable." });
        return;
      }
      if (
        !["failed", "stopped"].includes(original.status) ||
        !isValidCheckpoint(checkpoint)
      ) {
        sendJson(response, 409, {
          error: "Cette exécution ne possède pas de checkpoint récupérable.",
        });
        return;
      }
      const hasBudget =
        checkpoint.budget !== undefined &&
        Object.keys(checkpoint.budget).length > 0;
      if (hasBudget) {
        if (
          !checkpoint.recoverySafe ||
          !checkpoint.budgetConsumption ||
          checkpoint.checkpointedAt === undefined ||
          checkpoint.eventSequence === undefined
        ) {
          sendJson(response, 409, {
            error:
              "La reprise avec budget est indisponible : les consommations du checkpoint ne sont pas vérifiables.",
          });
          return;
        }
      }
      if (
        checkpoint.recoverySafe !== true ||
        checkpoint.eventSequence === undefined
      ) {
        sendJson(response, 409, {
          error:
            "La reprise est refusée : la sécurité du checkpoint n’est pas vérifiable.",
        });
        return;
      }
      try {
        if (
          store.hasUnsafeActivityAfterCheckpoint(
            recovery[1],
            checkpoint.eventSequence,
          )
        ) {
          sendJson(response, 409, {
            error:
              "La reprise est refusée : une activité a eu lieu après le checkpoint.",
          });
          return;
        }
      } catch {
        sendJson(response, 503, {
          error: "Vérification du checkpoint impossible.",
        });
        return;
      }
      if (checkpoint.remainingTurns === 0) {
        sendJson(response, 409, {
          error: "Aucun tour ne reste pour reprendre cette exécution.",
        });
        return;
      }
      if (!runtime.getAgent(checkpoint.agentId)) {
        sendJson(response, 409, {
          error: "L’agent du checkpoint doit être enregistré avant la reprise.",
        });
        return;
      }
      const recoveryProvider = (
        runtime.getAgent(checkpoint.agentId)?.agent as
          | (Agent & { providerId?: unknown })
          | undefined
      )?.providerId;
      if (
        config &&
        !(isProviderId(recoveryProvider)
          ? config.hasProvider(recoveryProvider)
          : config.configured)
      ) {
        sendJson(response, 503, {
          error:
            "Configurez une clé de fournisseur avant de lancer une exécution.",
        });
        return;
      }
      const runId = crypto.randomUUID();
      const recoveryCheckpoint =
        checkpoint.budget &&
        checkpoint.budgetConsumption &&
        checkpoint.checkpointedAt !== undefined
          ? {
              ...checkpoint,
              budgetConsumption: {
                ...checkpoint.budgetConsumption,
                elapsedMs:
                  checkpoint.budgetConsumption.elapsedMs +
                  Math.max(0, Date.now() - checkpoint.checkpointedAt),
              },
              checkpointedAt: Date.now(),
            }
          : checkpoint;
      const resumedConsumption = recoveryCheckpoint.budgetConsumption;
      if (
        checkpoint.budget?.maxTotalTokens !== undefined &&
        resumedConsumption &&
        resumedConsumption.tokens >= checkpoint.budget.maxTotalTokens
      ) {
        sendJson(response, 409, {
          error: "Le budget de tokens de cette exécution est déjà épuisé.",
        });
        return;
      }
      if (
        checkpoint.budget?.maxDurationMs !== undefined &&
        resumedConsumption &&
        resumedConsumption.elapsedMs >= checkpoint.budget.maxDurationMs
      ) {
        sendJson(response, 409, {
          error: "Le budget de durée de cette exécution est déjà épuisé.",
        });
        return;
      }
      try {
        store.saveRecoveryRun({ runId, status: "running" }, recoveryCheckpoint);
        supervision.linkRecovery(runId, recovery[1]);
      } catch {
        sendJson(response, 503, {
          error: "Enregistrement de l’exécution impossible.",
        });
        return;
      }
      launch(runId, {
        agentId: checkpoint.agentId,
        messages: checkpoint.messages as AgentRunOptions["messages"],
        contextVariables: checkpoint.contextVariables,
        maxTurns: checkpoint.remainingTurns,
        budget: checkpoint.budget,
        budgetConsumption: recoveryCheckpoint.budgetConsumption,
        modelOverride: checkpoint.modelOverride,
      });
      sendJson(response, 202, { runId, status: "running" });
      return;
    }

    const usageLookup = url.pathname.match(
      /^\/api\/runs\/([a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12})\/usage$/i,
    );
    if (request.method === "GET" && usageLookup) {
      try {
        const runId = usageLookup[1];
        if (!(results.get(runId) ?? store.getRun(runId)))
          sendJson(response, 404, { error: "Exécution introuvable." });
        else sendJson(response, 200, store.getObservedUsage(runId));
      } catch {
        sendJson(response, 503, { error: "Consommation indisponible." });
      }
      return;
    }

    const checkpointMessages = url.pathname.match(
      /^\/api\/runs\/([a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12})\/checkpoint-messages$/i,
    );
    if (request.method === "GET" && checkpointMessages) {
      try {
        const runId = checkpointMessages[1];
        const run = results.get(runId) ?? store.getRun(runId);
        const checkpoint: unknown = run
          ? store.getCheckpoint(runId)
          : undefined;
        if (!run || checkpoint === undefined) {
          sendJson(response, 404, {
            error: "Messages du checkpoint indisponibles.",
          });
        } else if (
          !isRecord(checkpoint) ||
          !Array.isArray(checkpoint.messages) ||
          !checkpoint.messages.every(
            (message: unknown) =>
              isRecord(message) && typeof message.role === "string",
          )
        ) {
          sendJson(response, 503, {
            error: "Messages du checkpoint indisponibles.",
          });
        } else {
          sendJson(response, 200, {
            runId,
            source: "checkpoint",
            complete: false,
            messages: checkpoint.messages,
          });
        }
      } catch {
        sendJson(response, 503, {
          error: "Messages du checkpoint indisponibles.",
        });
      }
      return;
    }

    const transcriptLookup = url.pathname.match(
      /^\/api\/runs\/([a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12})\/messages$/i,
    );
    if (request.method === "GET" && transcriptLookup) {
      try {
        const transcript = store.getTranscript(transcriptLookup[1]);
        if (!transcript)
          sendJson(response, 404, {
            error: "Historique des messages indisponible.",
          });
        else sendJson(response, 200, transcript);
      } catch {
        sendJson(response, 503, {
          error: "Historique des messages indisponible.",
        });
      }
      return;
    }

    const runLookup = url.pathname.match(
      /^\/api\/runs\/([a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12})$/i,
    );
    if (request.method === "GET" && runLookup) {
      let result: RunResult | undefined;
      try {
        result = results.get(runLookup[1]) ?? store.getRun(runLookup[1]);
      } catch {
        sendJson(response, 503, {
          error: "Historique des exécutions indisponible.",
        });
        return;
      }
      if (!result) {
        sendJson(response, 404, { error: "Exécution introuvable." });
      } else if (result.status === "running") {
        // A terminal event may precede settlement of runtime.run().
        sendJson(response, 200, {
          runId: result.runId,
          status:
            runtime.getRunStatus(result.runId) === "paused"
              ? "paused"
              : "running",
        });
      } else {
        sendJson(response, 200, result);
      }
      return;
    }

    const runAction = url.pathname.match(
      /^\/api\/runs\/([a-f\d-]+)\/(pause|resume|stop)$/i,
    );
    if (request.method === "POST" && runAction) {
      const [, runId, action] = runAction;
      const succeeded =
        action === "pause"
          ? runtime.pauseRun(runId)
          : action === "resume"
            ? runtime.resumeRun(runId)
            : runtime.stopRun(runId);
      sendJson(response, succeeded ? 200 : 409, {
        status: runtime.getRunStatus(runId) ?? "unknown",
        ...(succeeded
          ? {}
          : {
              error:
                "Cette exécution n’accepte pas cette action dans son état actuel.",
            }),
      });
      return;
    }

    sendJson(response, 404, { error: "Route introuvable." });
  });
  monitoring.startScheduler();
  schedules.start();
  server.once("close", () => {
    missions.shutdown();
    monitoring.stopScheduler();
    schedules.stop();
    serverClosed = true;
    unsubscribe();
    for (const [approvalId, waiter] of approvalWaiters) {
      const approval = store.getApprovalRequest(approvalId);
      waiter(false);
      if (approval) runtime.stopRun(approval.runId);
    }
    approvalWaiters.clear();
    if (!options.store) store.close();
  });
  return server;
}

function setCommonHeaders(response: ServerResponse): void {
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader("cache-control", "no-store");
}

function writeAudit(
  store: SqliteRunStore,
  action: string,
  subject: string,
  outcome: string,
  details: Record<string, unknown>,
): void {
  store.appendAuditEntry({
    id: crypto.randomUUID(),
    actor: "local-user",
    action,
    subject,
    outcome,
    createdAt: new Date().toISOString(),
    details,
  });
}

function publicApproval(
  approval: StoredApprovalRequest,
): Omit<StoredApprovalRequest, "continuation" | "arguments"> & {
  arguments: Record<string, unknown>;
} {
  return {
    id: approval.id,
    runId: approval.runId,
    agentId: approval.agentId,
    toolCallId: approval.toolCallId,
    toolName: approval.toolName,
    arguments: maskSensitiveArguments(approval.arguments),
    status: approval.status,
    createdAt: approval.createdAt,
    expiresAt: approval.expiresAt,
    ...(approval.decidedAt ? { decidedAt: approval.decidedAt } : {}),
  };
}

function hasSinglePendingToolCall(approval: StoredApprovalRequest): boolean {
  const messages = approval.continuation.messages;
  if (!Array.isArray(messages)) return false;
  let assistantIndex = messages.length - 1;
  while (assistantIndex >= 0) {
    const message: unknown = messages[assistantIndex];
    if (
      isRecord(message) &&
      message.role === "assistant" &&
      Array.isArray(message.tool_calls)
    )
      break;
    assistantIndex -= 1;
  }
  if (assistantIndex < 0) return false;
  const assistant = messages[assistantIndex];
  if (!isRecord(assistant) || !Array.isArray(assistant.tool_calls))
    return false;
  const calls = assistant.tool_calls;
  if (
    !calls.every(
      (call: unknown) => isRecord(call) && typeof call.id === "string",
    )
  )
    return false;
  const completed = new Set(
    messages
      .slice(assistantIndex + 1)
      .filter(
        (message: unknown) => isRecord(message) && message.role === "tool",
      )
      .map((message: { tool_call_id?: unknown }) => message.tool_call_id),
  );
  const pending = calls.filter(
    (call: { id: string }) => !completed.has(call.id),
  );
  return pending.length === 1 && pending[0].id === approval.toolCallId;
}

function maskSensitiveArguments(
  value: Record<string, unknown>,
): Record<string, unknown> {
  const mask = (item: unknown, key = ""): unknown => {
    if (
      /(?:secret|token|password|passwd|api[_-]?key|authorization|credential)/i.test(
        key,
      )
    )
      return "[REDACTED]";
    if (Array.isArray(item)) return item.map((child) => mask(child));
    if (!isRecord(item)) return item;
    return Object.fromEntries(
      Object.entries(item).map(([childKey, child]) => [
        childKey,
        mask(child, childKey),
      ]),
    );
  };
  return mask(value) as Record<string, unknown>;
}

function sendJson(
  response: ServerResponse,
  statusCode: number,
  body: unknown,
): void {
  response.writeHead(statusCode).end(JSON.stringify(body));
}

function safeError(error: unknown): string {
  if (error instanceof BudgetExceededError)
    return `La limite d’exécution « ${error.limit} » a été atteinte.`;
  if (error instanceof BudgetUsageUnavailableError)
    return "Budget de tokens : usage fournisseur indisponible ou invalide ; exécution interrompue.";
  if (isRecord(error)) {
    const status = error.status;
    if (status === 401)
      return "Le fournisseur a refusé l’authentification (401). Vérifiez la configuration.";
    if (status === 403)
      return "Le fournisseur a refusé l’accès (403). Vérifiez les autorisations.";
    if (status === 429)
      return "Le fournisseur a limité la requête (429). Réessayez plus tard.";
    if (typeof status === "number" && status >= 500 && status <= 599)
      return "Le service du fournisseur est indisponible. Réessayez plus tard.";
    if (
      typeof error.code === "string" &&
      [
        "ECONNRESET",
        "ECONNREFUSED",
        "ENOTFOUND",
        "ETIMEDOUT",
        "EAI_AGAIN",
        "UND_ERR_CONNECT_TIMEOUT",
      ].includes(error.code)
    ) {
      return "La connexion au fournisseur a échoué. Vérifiez le réseau et réessayez.";
    }
    if (
      error.name === "APIConnectionError" ||
      error.name === "APIConnectionTimeoutError"
    )
      return "La connexion au fournisseur a échoué. Vérifiez le réseau et réessayez.";
  }
  return "L’exécution a échoué. Vérifiez la configuration et réessayez.";
}

function parseRunBudget(value: unknown): RunBudget | null {
  if (!isRecord(value)) return null;
  const allowed: Record<keyof RunBudget, number> = {
    maxTotalTokens: 1,
    maxDurationMs: 1,
    maxToolCalls: 0,
    maxHandoffs: 0,
  };
  const parsed: RunBudget = {};
  for (const [key, min] of Object.entries(allowed)) {
    const candidate = value[key];
    if (candidate === undefined) continue;
    if (
      typeof candidate !== "number" ||
      !Number.isSafeInteger(candidate) ||
      candidate < min
    )
      return null;
    parsed[key as keyof RunBudget] = candidate;
  }
  if (Object.keys(value).some((key) => !Object.hasOwn(allowed, key)))
    return null;
  return parsed;
}

function isValidCheckpoint(value: unknown): value is AgentRunCheckpoint {
  if (
    !isRecord(value) ||
    typeof value.agentId !== "string" ||
    !value.agentId.trim() ||
    !Array.isArray(value.messages) ||
    !value.messages.every(
      (message: unknown) =>
        isRecord(message) && typeof message.role === "string",
    ) ||
    !isRecord(value.contextVariables) ||
    typeof value.maxTurns !== "number" ||
    !Number.isInteger(value.maxTurns) ||
    value.maxTurns < 1 ||
    value.maxTurns > 12 ||
    typeof value.remainingTurns !== "number" ||
    !Number.isInteger(value.remainingTurns) ||
    value.remainingTurns < 0 ||
    value.remainingTurns >= value.maxTurns ||
    (value.budget !== undefined && parseRunBudget(value.budget) === null) ||
    (value.recoverySafe !== undefined &&
      typeof value.recoverySafe !== "boolean") ||
    (value.modelOverride !== undefined &&
      (typeof value.modelOverride !== "string" ||
        !value.modelOverride.trim() ||
        value.modelOverride.length > 120))
  )
    return false;
  if (value.budgetConsumption !== undefined) {
    if (!isRecord(value.budgetConsumption)) return false;
    for (const key of ["tokens", "toolCalls", "handoffs", "elapsedMs"]) {
      const count = value.budgetConsumption[key];
      if (
        typeof count !== "number" ||
        !Number.isSafeInteger(count) ||
        count < 0
      )
        return false;
    }
  }
  if (
    value.checkpointedAt !== undefined &&
    (typeof value.checkpointedAt !== "number" ||
      !Number.isSafeInteger(value.checkpointedAt) ||
      value.checkpointedAt < 0 ||
      value.checkpointedAt > Date.now())
  )
    return false;
  if (
    value.eventSequence !== undefined &&
    (typeof value.eventSequence !== "number" ||
      !Number.isSafeInteger(value.eventSequence) ||
      value.eventSequence < 0)
  )
    return false;
  return true;
}

function safeEvent(event: MonitoringRuntimeEvent): MonitoringRuntimeEvent {
  if (event.type !== "run.failed") return event;
  const safe = { ...event };
  delete safe.metadata;
  return safe;
}

async function readJson(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.byteLength;
    if (size > MAX_BODY_BYTES) {
      sendJson(response, 413, { error: "La requête est trop volumineuse." });
      return null;
    }
    chunks.push(buffer);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!isRecord(value)) throw new Error("Expected object");
    return value;
  } catch {
    sendJson(response, 400, {
      error: "Le corps doit être un objet JSON valide.",
    });
    return null;
  }
}

function openEventStream(
  response: ServerResponse,
  store: InMemoryRuntimeEventStore,
): void {
  response.setHeader("content-type", "text/event-stream; charset=utf-8");
  response.setHeader("connection", "keep-alive");
  response.setHeader("x-accel-buffering", "no");
  response.writeHead(200);
  response.write(": connected\n\n");
  for (const event of store.list({ limit: 100 }).reverse()) {
    response.write(
      `id: ${event.id}\nevent: runtime\ndata: ${JSON.stringify(safeEvent(event))}\n\n`,
    );
  }
  const unsubscribe = store.subscribe((event) => {
    response.write(
      `id: ${event.id}\nevent: runtime\ndata: ${JSON.stringify(safeEvent(event))}\n\n`,
    );
  });
  const heartbeat = setInterval(
    () => response.write(": keep-alive\n\n"),
    20_000,
  );
  response.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function listenOnLoopback(
  server = createMonitoringServer(),
): Promise<AddressInfo> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(Number(process.env.PORT ?? 8787), "127.0.0.1", resolve);
  });
  return server.address() as AddressInfo;
}

function createRuntime(
  credentials?: CredentialStore,
  memory?: AgentMemoryStore,
): MonitoringRuntime {
  const configuredModel = process.env.MODEL_NAME?.trim();
  const provider = isProviderId(process.env.MODEL_PROVIDER)
    ? process.env.MODEL_PROVIDER
    : providerForModel(configuredModel ?? DEFAULT_MODELS.openai);
  const model = configuredModel || DEFAULT_MODELS[provider];
  return new MonitoringRuntime(
    new ConfigurableOpenAIProvider(
      process.env.LLM_API_KEY ??
        process.env[PROVIDERS[provider].envVar],
      undefined,
      {
        provider,
        model,
      },
      credentials,
    ),
    undefined,
    memory,
  );
}

/** Démarre l'application complète : utilisé par « npm start » et par l'application de bureau. */
export async function startApp(options: {
  dbPath: string;
  port: number;
  dashboardDir?: string;
  filesDir?: string;
  outputDir?: string;
  logDir?: string;
}) {
  const log = options.logDir ? installFileLog(options.logDir) : undefined;
  const failed = (error: unknown): never => {
    log?.write(`[démarrage] ${error instanceof Error ? error.message : String(error)}`);
    log?.restore();
    throw error;
  };
  let store: SqliteRunStore;
  try {
    store = new SqliteRunStore(options.dbPath);
  } catch (error) {
    return failed(error);
  }
  let server: ReturnType<typeof createMonitoringServer>;
  try {
    server = createMonitoringServer(createRuntime(new SystemCredentialStore(), store), {
      store,
      dashboardDir: options.dashboardDir,
      filesDir: options.filesDir,
      outputDir: options.outputDir,
      tavilyKey: new SystemTavilyKey(),
      firecrawlKey: new SystemTavilyKey("firecrawl"),
    });
  } catch (error) {
    store.close();
    return failed(error);
  }
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port, "127.0.0.1", resolve);
    });
  } catch (error) {
    server.close();
    store.close();
    return failed(error);
  }
  const { port } = server.address() as AddressInfo;
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => {
        store.close();
        log?.restore();
        resolve();
      });
      server.closeAllConnections();
    });
  return { url: `http://127.0.0.1:${port}`, close };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const store = new SqliteRunStore(process.env.DB_PATH ?? "agent-ia.db");
  const server = createMonitoringServer(
    createRuntime(new SystemCredentialStore(), store),
    { store, tavilyKey: new SystemTavilyKey(), firecrawlKey: new SystemTavilyKey("firecrawl") },
  );
  server.once("close", () => store.close());
  const shutdown = () => {
    server.close(() => process.exit(0));
    server.closeAllConnections();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  void listenOnLoopback(server)
    .then((address) => {
      console.info(
        `Agent IA Monitor disponible sur http://127.0.0.1:${address.port}`,
      );
    })
    .catch((error: unknown) => {
      console.error(
        error instanceof Error
          ? error.message
          : "Impossible de démarrer le serveur.",
      );
      process.exitCode = 1;
    });
}
