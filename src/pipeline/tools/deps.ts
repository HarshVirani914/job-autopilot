// Everything the pipeline tools use, built once by createPipelineServer and handed to every tool group.

import type { AccountsDeps } from "../../accounts/accounts.ts";
import type { AnswersConfig } from "../../answers/provenance.ts";
import type { ApplyingConfig } from "../../applying/apply.ts";
import type { registerApplyingTools } from "../../applying/tools.ts";
import type { DiscoveryConfig } from "../../discovery/discover.ts";
import type { RunLimiters } from "../../discovery/limiter.ts";
import type { StagingConfig } from "../../documents/staging.ts";
import type { ModelService } from "../../model-proxy/run.ts";
import type { PacingOptions } from "../../pacing/tools.ts";
import type { RetentionConfig } from "../../retention/retention.ts";
import type { ChatLinks, ChatNotifier } from "../../review/notify.ts";
import type { TailoringConfig } from "../../tailoring/tailor.ts";
import type { BackgroundDiscovery } from "../flow.ts";
import type { RunStore } from "../store.ts";

/** What every tool group needs, built once per MCP session by createPipelineServer. */
export interface ToolDeps {
  store: RunStore;
  discovery: DiscoveryConfig;
  tailoring: TailoringConfig;
  pacing: PacingOptions;
  modelProxy: ModelService | null;
  answers: AnswersConfig;
  staging: StagingConfig;
  applying: ApplyingConfig;
  accounts: Pick<AccountsDeps, "vault" | "browser" | "mail" | "mailFrom">;
  logsDir: string;
  chat: { notifier: ChatNotifier; links: ChatLinks };
  limiters: RunLimiters;
  background: BackgroundDiscovery;
  retention: RetentionConfig;
  /** What the applying and route tools need; built in createPipelineServer. */
  applyingDeps: Parameters<typeof registerApplyingTools>[2];
  /** What the account and reply tools need; built in createPipelineServer. */
  accountsDeps: AccountsDeps;
}