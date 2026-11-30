// The pipeline MCP server: the tools an agent uses to drive a run.

import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { defaultDiscoveryConfig, type DiscoveryConfig } from "../discovery/discover.ts";
import { RunLimiters } from "../discovery/limiter.ts";
import { dataPaths } from "../config/data-dir.ts";
import { defaultStagingConfig, type StagingConfig } from "../documents/staging.ts";
import { defaultAnswersConfig, type AnswersConfig } from "../answers/provenance.ts";
import { defaultApplyingConfig, type ApplyingConfig } from "../applying/apply.ts";
import { registerBoardTools } from "../boards/tools.ts";
import type { AccountsDeps } from "../accounts/accounts.ts";
import { registerAccountTools } from "../accounts/tools.ts";
import { findConfirmation } from "../replies/replies.ts";
import { registerReplyTools } from "../replies/tools.ts";
import { defaultLogsDir, finishApplication, type RetentionConfig } from "../retention/retention.ts";
import { registerRetentionTools } from "../retention/tools.ts";
import { AccountsError, Vault } from "../accounts/vault.ts";
import { loadPipelineConfig } from "../pacing/config.ts";
import { registerSettingsTools } from "../settings/tools.ts";
import type { Settings } from "../settings/store.ts";
import { SiteLimits } from "../pacing/limits.ts";
import { registerSiteTools, type PacingOptions } from "../pacing/tools.ts";
import { chatNeedsYou, defaultChatLinks, LogNotifier, type ChatLinks, type ChatNotifier } from "../review/notify.ts";
import { defaultTailoringConfig, type TailoringConfig } from "../tailoring/tailor.ts";
import type { ModelService } from "../model-proxy/run.ts";
import { BackgroundDiscovery, registerFlowTools } from "./flow.ts";
import type { RunStore } from "./store.ts";
import { noteCallingAgent, registerRunbookTool, SERVER_INSTRUCTIONS } from "./runbook.ts";
import type { ToolDeps } from "./tools/deps.ts";
import { registerRunTools } from "./tools/run.ts";
import { registerDiscoveryTools } from "./tools/discovery.ts";
import { registerRegistryTools } from "./tools/registry.ts";
import { registerTailoringTools } from "./tools/tailoring.ts";
import { registerApplyTools } from "./tools/applying.ts";
import { registerModelTools } from "./tools/model.ts";

/** What the account tools need from main.ts. */
export type AccountsSetup = Pick<AccountsDeps, "vault" | "browser" | "mail" | "mailFrom">;

/** State that belongs to the server process, not to one MCP session. */
export interface ProcessState {
  limiters: RunLimiters;
  background: BackgroundDiscovery;
}

/** Creates the state one server process shares across its MCP sessions. */
export function newProcessState(): ProcessState {
  return { limiters: new RunLimiters(), background: new BackgroundDiscovery() };
}

/** Builds one MCP server with every pipeline tool over `store`. */
export function createPipelineServer(
  store: RunStore,
  discovery: DiscoveryConfig = defaultDiscoveryConfig,
  tailoring: TailoringConfig = { ...defaultTailoringConfig, profilePath: discovery.profilePath },
  // main.ts passes counters kept in the state database; this default keeps them in memory.
  pacing: PacingOptions = { configPath: dataPaths({}).pipelinePath, limits: new SiteLimits(":memory:", discovery.now), now: discovery.now },
  modelProxy: ModelService | null = null,
  answers: AnswersConfig = { ...defaultAnswersConfig, profilePath: discovery.profilePath },
  staging: StagingConfig = defaultStagingConfig,
  applying: ApplyingConfig = defaultApplyingConfig,
  // main.ts passes the vault, the browser proxy and the mailbox; without them every account tool is refused.
  accounts: AccountsSetup = { vault: new Vault("runs/vault.age", null, discovery.now), browser: null, mail: null, mailFrom: {} },
  // Where the agent harness writes its logs and step screenshots; retention deletes them after 15 days.
  logsDir: string = defaultLogsDir,
  // Where a job that needs the user is announced: the Hermes chat, with links.
  chat: { notifier: ChatNotifier; links: ChatLinks } = { notifier: new LogNotifier(), links: defaultChatLinks },
  // The process's own state: the per-host limiters and the background discovery read. Over
  // HTTP main.ts passes one set to the server of every MCP session.
  processState: ProcessState = newProcessState(),
  // The settings, offered to the agent read-only (get_settings).
  settings: Settings | null = null,
): McpServer {
  const server = new McpServer({ name: "otium-pipeline", version: "0.1.0" }, { instructions: SERVER_INSTRUCTIONS });
  // Outermost: every call, refused ones too, notes which agent harness is at work (any MCP client).
  noteCallingAgent(server, (name) => store.usage.noteAgent(name));
  registerRunbookTool(server);
  const { limiters, background } = processState;
  const retention: RetentionConfig = {
    proofDir: applying.proofDir,
    stagingDir: staging.stagingDir,
    logsDir,
    applicationsDir: join(tailoring.dataDir, "applications"),
  };

  const applyingDeps = {
    applying,
    staging: { ...staging, dataDir: tailoring.dataDir },
    answers,
    tracker: tailoring,
    now: discovery.now,
    needsYou: chatNeedsYou(chat.notifier, chat.links),
    browser: accounts.browser,
    // Whether the agent already has an account on a portal; null when it can make none.
    hasAccount: async (host: string): Promise<boolean | null> => {
      try {
        return (await accounts.vault.entry(host)) !== undefined;
      } catch (error) {
        if (error instanceof AccountsError) return null;
        throw error;
      }
    },
    sites: { limits: pacing.limits, configPath: pacing.configPath, origins: applying.origins },
    // Queued jobs the user approved in the morning review go out in the next live run.
    releaseApproved: () => store.queue.releaseApproved(),
    // A portal that lands on its candidate profile after Submit: the employer's
    // confirmation mail is the proof (accountsDeps is set below, before any call).
    confirmationMail: async (jobId: string, since: Date) => {
      const run = store.latestRun();
      const job = run ? store.jobs.inRun(run.id).find((j) => j.id === jobId) : undefined;
      const app = store.applications.application(jobId);
      if (!run || !job || !app) return null;
      const mail = await findConfirmation(
        store,
        accountsDeps,
        { runId: run.id, jobId, system: app.system, company: job.company ?? "", role: job.title ?? "", applyUrl: app.applyUrl },
        since,
      );
      return mail && { id: mail.id, from: mail.from, receivedAt: mail.receivedAt, subject: mail.subject };
    },
    // An application that finished: its step screenshots and staged uploads go at once.
    onSubmitted: (runId: string, jobId: string) => {
      try {
        finishApplication(store, retention, runId, jobId);
      } catch (error) {
        console.error(`retention cleanup failed: ${error instanceof Error ? error.name : typeof error}`);
      }
    },
  };
  const accountsDeps = {
    ...accounts,
    config: () => loadPipelineConfig(pacing.configPath),
    applying: applyingDeps,
    now: discovery.now,
  };
  const deps: ToolDeps = {
    store,
    discovery,
    tailoring,
    pacing,
    modelProxy,
    answers,
    staging,
    applying,
    accounts,
    logsDir,
    chat,
    limiters,
    background,
    retention,
    applyingDeps,
    accountsDeps,
  };
  registerRunTools(server, deps);
  registerDiscoveryTools(server, deps);
  registerRegistryTools(server, deps);
  registerTailoringTools(server, deps);
  registerApplyTools(server, deps);
  registerRetentionTools(server, store, retention, discovery.now);
  registerAccountTools(server, store, accountsDeps);
  registerReplyTools(server, store, accountsDeps);
  registerSiteTools(server, store, pacing);
  registerBoardTools(server, store, { discovery, pacing, origins: applying.origins });
  registerFlowTools(server, store, { discovery, limiters, background, pacing });
  registerModelTools(server, deps);
  registerSettingsTools(server, settings);

  return server;
}