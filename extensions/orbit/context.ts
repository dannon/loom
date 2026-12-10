/**
 * Context injection for the Orbit session.
 *
 * Notebook is the durable record. State is just connection + path. The agent
 * gets the notebook content (tail-capped excerpt + recent activity tail) and
 * Galaxy connection status injected at session start, plus tool-usage
 * guidance for the new markdown-and-invocation-block model.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getState, getNotebookPath } from "./state";
import { isTeamDispatchEnabled } from "./teams/is-enabled";
import { isSessionIndexEnabled } from "./session-index/is-enabled";
import { loadConfig } from "./config";
import { buildReadOnlyGalaxyBlock, galaxyReadOnly } from "./galaxy-grant";
import { notebookName } from "./notebook-anchors";
import { listEnabledSkillRepos, type ConfiguredSkillRepo } from "./skills";
import { STAGING_REPO_NAME, isBundledRepo } from "./vendor-skills";
import {
  stagingSkillEntries,
  resolveCatalogEntries,
  selectSkills,
  backgroundRefreshSkills,
  type SkillEntry,
} from "./skills-discovery";
import { isLocalExecDisabled, isLocalShellDisabled } from "./local-exec";
import { galaxyCredentials } from "./galaxy-api";
import { capabilityProfile } from "../../shared/capability-profile.js";
import { resolveWorkspaceStateDirName, type WorkspaceStateDirName } from "./workspace-state-dir";
import { SRA_IMPORT_GUIDANCE } from "./sra-import-gate";
import { galaxyRecoveryGuidance } from "./galaxy-recovery";
import { galaxyPollGuidance } from "./galaxy-poll-guard";
import { GALAXY_ARTIFACT_LINK_GUIDANCE } from "./galaxy-artifact-link-guidance";
import {
  buildUserInstructionsBlock,
  buildWorkspaceInstructionsContext,
  discoverInstructionFiles,
  takeShadowNotices,
} from "./user-instructions";
import { readEnv } from "../../shared/orbit-env.js";
import { renderSkillsRouter } from "../../shared/skills-router.js";
import { findingAWorkflow, invokingWorkflow } from "../../shared/galaxy-guidance.js";
import {
  activeModelBlock,
  artifactLinkGuidance,
  chatFormatting,
  currentDateBlock,
  draftingAPlan,
  executingAStep,
  galaxyCompactGuidance,
  galaxyTerminology,
  galaxyUnavailableBlock,
  gettingDataIn,
  noLocalShellBlock,
  operatingDiscipline,
  parameterReviewBlock,
  planConvention,
  recordWrites,
  verificationBlock,
} from "../../shared/prompt-blocks.js";
import { galaxyToolFamily } from "./galaxy-tool-source";
import {
  hasUsableToolSearch,
  isCompactContextWindow,
  syncSessionDeferredTools,
} from "./galaxy-tool-exposure";
import { clearStaleToolResults } from "./stale-tool-results";
import {
  buildReproductionLessonsContext,
  ORBIT_LESSONS_CONTEXT_TYPE,
} from "./lessons/reproduction-index";
import {
  buildGalaxyPageBindingBlock,
  buildHistoryBindingBlock,
  buildLiveNotebookContext,
  ORBIT_NOTEBOOK_CONTEXT_TYPE,
  ORBIT_WORKSPACE_INSTRUCTIONS_TYPE,
} from "./context-live";

export { buildGalaxyPageBindingBlock, buildHistoryBindingBlock };

/**
 * Execution mode gate. When the user has set executionMode=local in
 * config (footer toggle), the agent must not propose Galaxy steps even
 * if Galaxy is connected. Cloud mode is the default and the
 * unrestricted, per-plan-routing behavior.
 */
function buildActiveModelBlock(): string {
  const cfg = loadConfig();
  const active = cfg.llm?.active;
  const model = active ? cfg.llm?.providers?.[active]?.model : undefined;
  const block = activeModelBlock({ model, provider: active });
  return block ? `${block}\n` : "";
}

/**
 * Surface the Orbit tester ID directly into the prompt so the agent answers
 * "what's my tester ID?" from local config instead of guessing at Galaxy
 * (issue #189). The id is an opaque, non-secret beta-tester code stored in
 * ~/.orbit/config.json (or LOOM_TESTER_ID). Reads ONLY testerId -- never the
 * rest of the config, and never tells the agent to open the file (#183).
 */
export function buildTesterIdBlock(): string {
  const testerId = loadConfig().testerId || readEnv("TESTER_ID");
  if (!testerId) return "";
  return `## Orbit tester ID

This session's Orbit tester ID is **${testerId}**. It comes from the local
Orbit config, not from Galaxy. When the user asks about their tester ID,
report this value directly and do **not** call Galaxy tools such as
\`${galaxyToolFamily().tool("get_user")}\`. The tester ID is not a Galaxy account attribute; it's an
opaque, non-secret code that rides along on feedback submissions.
`;
}

/**
 * Stamp the host's current date into the system prompt so the agent never has
 * to guess "today" when it records a date in the durable notebook (issue #268:
 * a model wrote `Analysis date: 2025-07-14` into notebook.md for a run that
 * happened 2026-06-09). The date comes from the host clock, not the LLM.
 *
 * `now` is injectable so the value is deterministic under test. We read LOCAL
 * calendar components rather than UTC: the "run date" a human expects is the
 * host's wall-clock day, and an evening run in a behind-UTC timezone would
 * otherwise stamp tomorrow. Recomputed fresh on each agent start -- the
 * before_agent_start hook runs per turn (see the cache note in
 * setupContextInjection), so a session that crosses midnight picks up the new
 * date on the next turn rather than going stale.
 */
export function buildCurrentDateBlock(now: Date = new Date()): string {
  return `${currentDateBlock(now)}\n`;
}

export function buildExecutionModeBlock(): string {
  // With no local shell there is no Local execution mode to describe.
  if (isLocalShellDisabled()) return "";
  const cfg = loadConfig();
  if (cfg.executionMode !== "local") return "";
  return `## Execution mode: LOCAL

The user has set this project to local-only for this session. **Do NOT
propose Galaxy steps even if Galaxy is connected.** All step
routing must be \`[local]\`. When drafting a plan, mention this
constraint so the user understands the sandbox is intentional and can
flip the toggle to Cloud if they want Galaxy back.
`;
}

// Without a file surface the tool is not registered, so the prompt must not
// send the model to it; the URL upload is the whole story there.
function uploadingLocalDataBlock(): string {
  if (pageNotebook()) {
    // The browser has no user machine to read from, but upload_file sends what its own tools
    // wrote (run_python, download_dataset) from its in-memory files.
    return `### Uploading local data

There is no user machine to read a file from in this shell: data on the web goes in by URL
upload. A file this shell's own tools wrote goes up with \`${galaxyToolFamily().tool("upload_file")}\`.
`;
  }
  if (isLocalExecDisabled()) {
    return `### Uploading local data

There is no user machine to read a file from in this shell, so there is no
local upload tool -- use the URL upload.
`;
  }
  return `### Uploading local data

To upload a file from the user's machine, call \`galaxy_upload_local_file\`
(resumable; handles large files without timing out). It is blocked in the web shell and the
interactive tool, where there is no user machine to read from -- use the URL upload there.
`;
}

// A session started before the Galaxy tools moved in-process carries calls under the retired MCP
// prefix and a greeting that asks for its connect(); a model following its own history calls a
// tool that no longer exists and can conclude Galaxy is down.
const LEGACY_GALAXY_PREFIX = "mcp__galaxy__";

function messageMentionsLegacyGalaxy(message: unknown): boolean {
  if (!message || typeof message !== "object") return false;
  const { content } = message as { content?: unknown };
  if (typeof content === "string") return content.includes(LEGACY_GALAXY_PREFIX);
  if (!Array.isArray(content)) return false;
  return content.some((part) => {
    if (!part || typeof part !== "object") return false;
    const { type, name, text } = part as { type?: unknown; name?: unknown; text?: unknown };
    if (type === "toolCall")
      return typeof name === "string" && name.startsWith(LEGACY_GALAXY_PREFIX);
    return type === "text" && typeof text === "string" && text.includes(LEGACY_GALAXY_PREFIX);
  });
}

function branchOf(ctx: ExtensionContext): readonly unknown[] {
  try {
    return ctx.sessionManager?.getBranch?.() ?? [];
  } catch {
    // A stale or headless ctx has no transcript to read, so nothing to warn about.
    return [];
  }
}

/** Whether a session branch holds Galaxy calls or instructions in the retired MCP spelling. */
export function transcriptUsesLegacyGalaxyNames(entries: readonly unknown[]): boolean {
  return entries.some((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const { type, message } = entry as { type?: unknown; message?: unknown };
    return type === "message" && messageMentionsLegacyGalaxy(message);
  });
}

function legacyGalaxyNamesBlock(tool: (name: string) => string): string {
  return `### Galaxy tool names in earlier turns

Earlier turns of this conversation call Galaxy tools as \`${LEGACY_GALAXY_PREFIX}<name>\` and may ask
for \`${LEGACY_GALAXY_PREFIX}connect()\` first. Those names are retired: the same tools are now called by
their own names (\`${tool("run_tool")}\`, \`${tool("get_histories")}\`, ...), there is no connect step,
and they are ready to use. Don't call an \`${LEGACY_GALAXY_PREFIX}\` tool, and don't tell the user Galaxy is
disconnected because one is missing.

`;
}

// The page-sync tools it names are not registered under a page record, which is already the page.
const RESUMING_GALAXY_WORK = `### Resuming existing Galaxy work ("pick up where I left off")

If the user asks to connect to, catch up on, or resume work they did in
the Galaxy interface (a history notebook / Page) and hasn't handed you a
page id:
1. Call \`notebook_list_galaxy_pages\` — their pages, most-recent first.
2. Prefer the most-recent entry that **has** a \`history_id\` (a real
   history notebook you can read back). An entry with \`history_id: null\`
   is a workflow *invocation report* — no bound history to read, so don't
   resume it for "catch up" unless the user names it specifically.
3. Echo your pick back and confirm before resuming ("Looks like you were
   working on <title> — picking that up.").
4. Call \`notebook_resume_from_galaxy\` with the chosen \`page_id\`. This
   binds the notebook and pulls the Page body into \`notebook.md\`.
5. Then read the bound history (its datasets/results) to see what actually
   happened before proposing new analysis.

`;

/**
 * Concise pointer to pi's native `tool_search` when the host defers long-tail tools (#660).
 * Omitted when `deferredTools` is false (e.g. browser worker) or when `tool_search` is not
 * registered, and adapts to local-only, read-only, page-notebook, and MCP capabilities.
 */
export function buildDeferredToolsBlock(opts?: { hasToolSearch?: boolean }): string {
  const profile = capabilityProfile();
  if (profile.deferredTools !== true) return "";
  if (opts?.hasToolSearch === false) return "";
  const readOnly = galaxyReadOnly();
  const localOnly = loadConfig().executionMode === "local";
  const deferredParts: string[] = [];
  if (!localOnly) {
    deferredParts.push(
      readOnly
        ? "Long-tail read-only Galaxy operations (pages, citations, tool panel, biocontainer lookup, UDT info, user/server info)"
        : "Long-tail Galaxy operations (pages, citations, tool panel, biocontainer lookup, UDT management, user/server info)",
    );
  }
  if (profile.mcpServers) {
    deferredParts.push("`brc-analytics` MCP tools (organisms, assemblies, lineage)");
  }
  deferredParts.push("dashboards");
  if (profile.notebook !== "page" && !readOnly && !localOnly) {
    deferredParts.push("notebook page sync");
  }
  deferredParts.push("`lessons_search`", "and `ena_runs`");
  const deferredList = deferredParts.join(", ");
  if (localOnly) {
    return `## Deferred tools (\`tool_search\`)

In local-only mode, ${deferredList} are deferred -- call \`tool_search\` with a keyword or tool name to load them on demand.
`;
  }
  const activeLead = readOnly
    ? "Core read-only Galaxy inspection and job-lookup tools are active directly."
    : "Core Galaxy, IWC, UDT, workflow, upload, and job-triage tools are active directly.";
  return `## Deferred tools (\`tool_search\`)

${activeLead} ${deferredList} are deferred -- call \`tool_search\` with a keyword or tool name to load them on demand.
`;
}

/**
 * Galaxy connection status block -- replaces the old Local|Remote toggle
 * with agent-side per-plan routing decisions.
 */
export function buildGalaxyContextBlock({
  legacyTranscript = false,
  compact = false,
}: { legacyTranscript?: boolean; compact?: boolean } = {}): string {
  const cfg = loadConfig();
  // Local mode short-circuits — no Galaxy guidance, even if connected.
  if (cfg.executionMode === "local") {
    return "";
  }
  const { url: galaxyUrl, apiKey } = galaxyCredentials();
  const connected = Boolean(galaxyUrl && apiKey);

  if (!connected) {
    // buildNoLocalShellBlock already explains the remote-only model in this
    // same prompt (both fire on isLocalShellDisabled), so here just flag that
    // Galaxy isn't connected -- don't restate "all execution is local", which
    // would contradict it.
    if (isLocalShellDisabled()) {
      return `\n${galaxyUnavailableBlock()}\n`;
    }
    return `
## Galaxy connection: NOT CONNECTED

No Galaxy credentials configured (\`GALAXY_URL\` / \`GALAXY_API_KEY\`).
All execution is local. If the user asks for an analysis that would
benefit from Galaxy-scale compute, suggest connecting via \`/connect\`
once — don't badger.
`;
  }

  const family = galaxyToolFamily();

  // A read-only launch has none of the tools the rest of this block sends the model to.
  if (galaxyReadOnly()) {
    return `
## Galaxy connection: ${galaxyUrl}

Galaxy is connected.
`;
  }

  if (compact) {
    const t = family.tool;
    const uploadLocal = pageNotebook()
      ? `For files written by this shell, use \`${t("upload_file")}\`.`
      : isLocalExecDisabled()
        ? "No local file upload in this shell -- use URL upload."
        : "Use `galaxy_upload_local_file` only for genuinely local files.";
    return `
## Galaxy connection: ${galaxyUrl}

Galaxy is connected.
${legacyTranscript ? `\n${legacyGalaxyNamesBlock(t)}` : ""}
${galaxyCompactGuidance({
  tool: t,
  local: !isLocalShellDisabled(),
  page: pageNotebook(),
  uploadLocal,
})}
`;
  }

  return `
## Galaxy connection: ${galaxyUrl}

Galaxy is connected.

${legacyTranscript ? legacyGalaxyNamesBlock(family.tool) : ""}${pageNotebook() ? "" : RESUMING_GALAXY_WORK}${findingAWorkflow({ tool: family.tool })}

${draftingAPlan({ tool: family.tool })}

${galaxyTerminology({ tool: family.tool })}

${uploadingLocalDataBlock()}
${gettingDataIn({ tool: family.tool })}

${SRA_IMPORT_GUIDANCE}
${invokingWorkflow({ tool: family.tool })}

${executingAStep()}
`;
}

// Resolved once per workspace for the life of the process: the system prompt
// is one cached block, and the agent creating the dir mid-session must not
// flip its name and bust that cache.
const stateDirNameByCwd = new Map<string, WorkspaceStateDirName>();
function sessionStateDirName(cwd: string): WorkspaceStateDirName {
  let name = stateDirNameByCwd.get(cwd);
  if (!name) {
    name = resolveWorkspaceStateDirName(cwd);
    stateDirNameByCwd.set(cwd, name);
  }
  return name;
}

/**
 * Local-tool environment convention -- per-analysis conda env rooted in
 * the analysis cwd. Always relevant; no longer mode-gated.
 */
export function buildLocalEnvContext(
  cwd: string = process.cwd(),
  opts: { compact?: boolean } = {},
): string {
  // No local shell (Windows remote-only): the conda/bash local-tool path does
  // not exist here -- don't coach the model to use a shell it can't reach.
  if (isLocalShellDisabled()) return "";
  const env = `${sessionStateDirName(cwd)}/env`;
  if (opts.compact) {
    return `
## Local-tool environment

- Use a per-analysis conda/mamba env at \`${env}/\` (\`-p ${env} -c bioconda -c conda-forge\`) and log installs under \`## Environment\` in \`notebook.md\`.
- Keep FASTQ/VCF/SAM gzip-compressed; do not decompress as setup.
- Check CPU/memory (\`nproc\`/\`sysctl -n hw.ncpu\`), leave 2 cores free, and pass multi-thread flags (\`-t\`/\`-p\`/\`-w\`/\`-@\`/\`--threads\`).
- Prefer omitting bash \`timeout\` over capping at 3600 s. Background jobs likely to run 10+ minutes (\`nohup sh -c '<cmd> > work/run.log 2>&1 && touch work/.done || touch work/.failed' >/dev/null 2>&1 & disown\`), return immediately, and note them under \`## Background jobs\` in \`notebook.md\`.
`;
  }
  return `
## Local-tool environment (per-analysis conda env)

Use a per-analysis conda env at \`${env}/\` (\`-p ${env} -c bioconda -c conda-forge\`; prefer \`mamba\` if installed). Create lazily (\`conda create -p ${env} -c bioconda -c conda-forge -y python=3.11\`), install in batches, run via \`conda run -p ${env}\` or \`${env}/bin/<cmd>\`, and record installs under \`## Environment\` in \`notebook.md\`. If neither conda nor mamba is installed, tell the user once and ask before falling back to system tools.

### Compressed inputs & machine capacity

- Keep FASTQ/VCF/SAM **gzip-compressed** (fastp, bwa, bowtie2, STAR, hisat2, salmon, samtools, seqkit, cutadapt, kraken2, minimap2, fastqc read \`.gz\` natively). Do not \`gunzip\`/\`zcat\` as setup unless justified in the plan.
- Before heavy local tools, check CPU (\`nproc\` / \`sysctl -n hw.ncpu\`, leave 2 cores free) and memory (\`free -m\` / \`vm_stat\`), and pass tool thread flags (\`-t\`, \`-p\`, \`-w\`, \`-@\`, \`-j\`, \`--threads\`, \`--runThreadN\`).

### Bash timeouts and long-running jobs

Pi's \`bash\` \`timeout\` is optional (seconds). Prefer **omitting \`timeout\`** over guess-capping at 3600 s. Keep routine conda installs and fastp/bwa/samtools synchronous; **background jobs likely to run 10+ minutes** (neural inference, large mmseqs2/foldseek, genome indexing, assemblies, pangenomes) so the chat turn isn't blocked:

\`\`\`bash
mkdir -p foldseek_work
nohup sh -c '${env}/bin/foldseek easy-cluster ... > foldseek_work/run.log 2>&1 \\
  && touch foldseek_work/.done || touch foldseek_work/.failed' > /dev/null 2>&1 &
disown
\`\`\`

Return immediately after launching, add a \`## Background jobs\` breadcrumb to \`notebook.md\` (job name, start time, log path -- skip PID), and poll \`.done\` / \`.failed\` + \`tail\` in a later bash call.
`;
}

/**
 * Remote-only execution note -- injected when there is no local shell
 * (LOOM_LOCAL_SHELL=off, i.e. Windows remote-only desktop). Replaces the
 * conda/bash blocks that are suppressed by the early returns above.
 */
export function buildNoLocalShellBlock(): string {
  if (!isLocalShellDisabled()) return "";
  if (!pageNotebook()) return `\n${noLocalShellBlock()}\n`;
  return `\n${noLocalShellBlock({
    instead: galaxyReadOnly()
      ? READ_ONLY_NOTEBOOK
      : `The notebook isn't a local file either: it is a Galaxy page, written with
\`${galaxyToolFamily().tool("update_page")}\`.`,
  })}\n`;
}

/**
 * Whether the notebook is the conversation's Galaxy page (the browser worker), written with
 * update_page, rather than notebook.md written with Edit/Write. The prompt blocks take the
 * difference as options; under a file record every one renders its desktop default.
 */
function pageNotebook(): boolean {
  return capabilityProfile().notebook === "page";
}

/** A read-only launch isn't given update_page and keeps no record, so nothing names the tool. */
const READ_ONLY_NOTEBOOK = `This read-only conversation keeps no notebook: findings go in your
replies.`;

/**
 * Plan-section convention block. Plans live as markdown sections, not
 * structured state. This guidance shapes how the agent drafts, reviews,
 * and eventually writes them.
 */
/**
 * Operating discipline rules: scope confirmation + secrets handling.
 * Conversation-level rules that apply to every turn, not specific to
 * plans / Galaxy / local execution.
 */
function buildOperatingDisciplineBlock(opts: { compact?: boolean } = {}): string {
  const exists = pageNotebook()
    ? galaxyReadOnly()
      ? "Nothing is saved in this read-only conversation: it keeps no notebook."
      : `A notebook write exists only after \`${galaxyToolFamily().tool("update_page")}\` runs and\nreturns success.`
    : undefined;
  return `${operatingDiscipline({
    ...(exists ? { exists } : {}),
    ...(opts.compact ? { compact: true } : {}),
  })}\n\n`;
}

/**
 * Verification discipline. This is deliberately brain-side policy:
 * shells render progress, but Orbit decides when evidence is sufficient to
 * call a research artifact complete.
 */
export function buildVerificationDisciplineBlock(opts: { compact?: boolean } = {}): string {
  const page = pageNotebook();
  // A read-only launch has no invocation record tools to confirm a run with.
  const runCheck = galaxyReadOnly()
    ? `confirm the run reached a terminal state with the relevant Galaxy
  inspection call,`
    : undefined;
  return `${verificationBlock({
    ...(page ? { recordFile: notebookName() } : {}),
    ...(opts.compact ? { local: !isLocalShellDisabled(), compact: true } : {}),
    ...(runCheck ? { runCheck } : {}),
  })}\n`;
}

function buildPlanConventionBlock(opts: { omitAnchors?: boolean; compact?: boolean } = {}): string {
  const omitAnchors = opts.omitAnchors === true;
  if (opts.compact) {
    const local = !isLocalShellDisabled();
    const cfg = loadConfig();
    const localOnly = local && cfg.executionMode === "local";
    const { url, apiKey } = galaxyCredentials();
    const galaxyConnected = !localOnly && Boolean(url && apiKey);
    const page = pageNotebook();
    return `${planConvention({
      tool: galaxyToolFamily().tool,
      local,
      omitAnchors,
      recordFile: page ? notebookName() : "`notebook.md`",
      compact: true,
      galaxyConnected,
      localOnly,
      readOnlyRecord: page && galaxyReadOnly(),
    })}\n`;
  }
  const page = pageNotebook()
    ? {
        intro: `The notebook is this conversation's Galaxy page, attached to its history, and
the project's durable log -- chronological, accumulates over the project's lifetime:
ad-hoc exploration, plan drafts, plan execution, interpretations, new
plans based on interpretations, and so on. Multiple plans coexist.`,
        recordFile: notebookName(),
        writeVerb: "write",
      }
    : {};
  return `${planConvention({
    tool: galaxyToolFamily().tool,
    omitAnchors,
    anchorGuidance: anchorGuidance(omitAnchors),
    ...page,
  })}\n`;
}

/** Render a step anchor only when anchors are safe for the active provider. */
/**
 * Inline guidance about anchors. Two versions:
 * - Safe providers (Anthropic, OpenAI, Google, etc.): teach anchors so
 *   invocation YAML blocks can reference steps unambiguously.
 * - Llama-4 family on litellm-routed proxies: don't write anchors --
 *   the proxy mistakes the curly-brace `{...}` for a tool-call boundary
 *   and rejects the whole response as "Invalid function calling output."
 *   The parser still accepts anchors when present, so existing notebooks
 *   keep working; we just don't ask the model to produce them.
 */
function anchorGuidance(omit: boolean): string {
  if (omit) {
    return `- Step anchors (\`{#plan-X-step-N}\` syntax) are supported by the
  parser but **do not write them**. The litellm proxy in front of this
  Llama-4 deployment mistakes the curly-brace anchor for a tool-call
  marker and rejects the response. Reference steps by their step number
  + plan letter instead (e.g. "Plan A step 2").`;
  }
  return `- Use \`{#plan-X-step-N}\` anchors so invocation YAML blocks can
  reference individual steps unambiguously. Place the anchor after the
  bold step title and before the description em-dash:
  \`- [ ] 1. **Step name** {#plan-a-step-1} — description\`.`;
}

/**
 * Chat formatting discipline. End-to-end testing showed the agent
 * live-narrating execution in chat as a stream of run-on tokens — no
 * blank lines between progress updates, adjacent **bold** markers
 * concatenating and failing to parse. Result: a wall of broken text.
 */
function buildChatFormattingBlock(opts: { compact?: boolean } = {}): string {
  if (opts.compact) {
    return `${chatFormatting({
      compact: true,
      links: artifactLinkGuidance({ compact: true }),
    })}\n`;
  }
  return `${chatFormatting()}

${GALAXY_ARTIFACT_LINK_GUIDANCE}
`;
}

/**
 * Parameter review discipline. Issue users hit: agent silently chose a
 * "biology-relevant" subset and hid the rest. Cure: show everything by
 * default; let the user opt into a curated view.
 */
function buildParameterReviewBlock(opts: { compact?: boolean } = {}): string {
  const page = pageNotebook();
  const rec = page ? notebookName() : "`notebook.md`";
  if (opts.compact) {
    return `${parameterReviewBlock({
      compact: true,
      recordFile: rec,
      readOnlyRecord: page && galaxyReadOnly(),
    })}\n`;
  }
  return `${parameterReviewBlock()}

Do not put the parameter table into ${rec} until the plan
itself has cleared the four-stage approval gate. The chat exchange is
the working surface for parameters; the notebook is the durable
record once everything is settled.
`;
}

/**
 * Notebook-write discipline. The notebook is the source of truth; many
 * user requests boil down to "write this in the notebook."
 */
function buildNotebookWriteBlock(opts: { compact?: boolean } = {}): string {
  if (opts.compact) {
    const t = galaxyToolFamily().tool;
    const nbPath = getNotebookPath() || "notebook.md";
    return `${recordWrites({
      compact: true,
      tool: t,
      page: pageNotebook(),
      readOnly: galaxyReadOnly(),
      howToWrite: `Edit \`${nbPath}\` directly with Edit/Write.`,
    })}\n`;
  }
  if (pageNotebook()) return `${recordWrites(pageNotebookWrites())}\n`;
  const nbPath = getNotebookPath() || "notebook.md";
  return `${recordWrites({
    tool: galaxyToolFamily().tool,
    howToWrite: `that is **a file edit on \`${nbPath}\`**. Use **Edit** or
**Write**. No structured tool needed; there are no \`analysis_*\` plan
tools anymore.`,
  })}\n`;
}

/** recordWrites' options under a page record: the page, update_page, and how to edit it. */
function pageNotebookWrites() {
  const tool = galaxyToolFamily().tool;
  const update = tool("update_page");
  if (galaxyReadOnly()) {
    return {
      tool,
      howToWrite: `that would be a notebook write, and this read-only conversation
keeps no notebook: put it in your reply instead.`,
      visibility: `Any notebook contents you are shown arrive as a separate project-data message,
which is reference`,
      writeVerb: "say so in your reply",
    };
  }
  return {
    tool,
    howToWrite: `that is an edit to **the notebook page**, this
conversation's Galaxy page, made with \`${update}\`: leave \`page_id\` out and the call writes
the notebook page. If the conversation has none yet, that first write makes it. There is no
notebook file, and no Edit or Write tool.`,
    editing: [
      `- **Add to the notebook a section at a time.** \`${update}({ section_heading,
  section_content })\` replaces that one section, or adds it at the end when the page has no
  such heading, and leaves the rest of the page alone. \`section_heading\` is the heading
  line itself, such as \`## Plan A: RNA-seq DE [remote]\`, and \`section_content\` starts with it.`,
      `- **\`content\` replaces the whole page.** Reach for it only to restructure the notebook,
  and then send the existing content with your addition merged in, never the new part alone --
  passing only the new text discards everything already recorded.`,
      `- **Leave the typed \`\`\`orbit-... blocks to Orbit.** It writes the run blocks itself and
  keeps them: a write that leaves one out gets it put back where it was, so never copy them, and
  a write that adds or changes one is refused.`,
    ],
    visibility: `The notebook's current contents are surfaced to you at the start of every
turn as a separate project-data message (head + tail for a long notebook),
so recent changes are always visible -- read the page with \`${tool("get_page")}\` when you need
the elided middle. That project-data message is reference`,
    writeVerb: `call \`${update}\``,
  };
}

/** Pure render of the skills system-prompt section from resolved catalog data. Exported for tests. */
export function renderSkillsSection(
  repos: ConfiguredSkillRepo[],
  entriesByRepo: Map<string, SkillEntry[]>,
  bundled: ReadonlySet<string> = new Set(),
  staging: ReadonlySet<string> = new Set(),
): string {
  // Only promise a refresh when something here is actually fetched. A bundled
  // repo is read from the package, so "refreshes each session" would be a
  // description of machinery that no longer runs for it.
  const allBundled = repos.every((r) => bundled.has(r.name) || staging.has(r.name));
  // A repo-less fetch goes to the first *configured* repo, never a staging one,
  // so when nothing is configured every fetch line has to name its repo.
  const defaultRepo = repos.find((r) => !staging.has(r.name))?.name ?? null;
  const freshness = allBundled
    ? `The catalog below ships with Orbit and reads from disk, so it works offline.`
    : `The catalog below refreshes each session; deep reference docs cache for 24h.`;
  return renderSkillsRouter(
    repos.map((r) => ({
      name: r.name,
      label: staging.has(r.name)
        ? "staging in Orbit until it moves to a permanent home"
        : `${r.url} (${bundled.has(r.name) ? "bundled" : `branch: ${r.branch || "main"}`})`,
    })),
    new Map(
      [...entriesByRepo].map(([name, entries]) => [
        name,
        entries.map((e) => ({ ...e, whenToUse: e.when_to_use })),
      ]),
    ),
    { freshness, defaultRepoPhrase: "the first enabled repo", defaultRepo },
  );
}

/** Exported so a test can measure the section the system prompt actually gets. */
export function buildSkillsContext(): string {
  const repos = listEnabledSkillRepos();
  const entriesByRepo = new Map<string, SkillEntry[]>();
  const bundled = new Set<string>();
  for (const r of repos) {
    if (isBundledRepo(r)) bundled.add(r.name);
    entriesByRepo.set(r.name, selectSkills(resolveCatalogEntries(r)));
  }
  const staging = new Set<string>();
  const stagingEntries = stagingSkillEntries();
  if (stagingEntries) {
    staging.add(STAGING_REPO_NAME);
    repos.push({ name: STAGING_REPO_NAME, url: "", branch: "" });
    entriesByRepo.set(STAGING_REPO_NAME, selectSkills(stagingEntries));
  }
  // Don't emit a contentless skills section. If nothing resolved -- a user-added
  // repo whose catalog has not been fetched yet, and nothing of it in the
  // package -- stay silent until the background refresh populates it next
  // session.
  const hasAny = [...entriesByRepo.values()].some((e) => e.length > 0);
  if (!hasAny) return "";
  return renderSkillsSection(repos, entriesByRepo, bundled, staging);
}

/**
 * System-prompt block describing team_dispatch usage. Empty when the
 * experimental flag is off so default sessions never see guidance for a
 * tool that isn't registered.
 */
function buildTeamDispatchContext(): string {
  if (!isTeamDispatchEnabled()) return "";
  return `
## Team dispatch (for specialist sub-tasks)

When the user asks for a short-lived specialist team (e.g. "start a team
for literature review — one finds papers, one validates"), call the
\`team_dispatch\` tool. It runs a two-role critic loop (proposer → critic)
and returns the converged output.

MVP limitation: team roles have NO tool access. Any external data the
team needs (search results, file contents, notebook excerpts) MUST be
gathered by you first with your own tools, then included verbatim in
the TeamSpec.description before dispatching.

Composing the TeamSpec:
- Exactly two roles. The first proposes; the second critiques.
- The critic must end its turn with a JSON line:
  \`{"approved": boolean, "critique": string}\`. The team_dispatch tool
  injects this into the critic's system preamble — leave the critic's
  \`system_prompt\` focused on domain criteria.
- \`max_rounds\` defaults to 5 if omitted.
- \`model\` (per-role or team-wide) is optional; default is the session model.

Confirmation heuristic: if the user's request gives concrete roles, task
framing, and success criteria, dispatch without asking. If vague (e.g.
"use a team"), propose the TeamSpec in chat and ask for approval first.
`;
}

/**
 * System-prompt block describing the session-index tools. Empty when the
 * experimental flag is off (tools aren't registered either, so mentioning
 * them would mislead the model).
 */
export function buildSessionIndexContext(): string {
  if (!isSessionIndexEnabled()) return "";
  return `
## Prior-session recall

You have access to your prior analysis sessions via \`chat_search\`,
\`chat_find_tool_calls\`, and \`chat_session_context\`. Use them when:

- The user references past work ("when we worked on X").
- You need to recall a prior decision or rationale.
- You want to reuse parameters from a previous session.

Searches default to all sessions across all projects. Pass
\`scope: 'cwd'\` to scope to the current analysis directory. Retrieved
entries may pre-date compaction — surface them verbatim when the user
asks what was said.
`;
}

/**
 * Heuristic id-based detector for Llama-4 family models. The actual bug
 * we're working around lives in the litellm Llama-4 adapter (used by the
 * SambaNova-on-TACC proxy and some other Llama-4 deployments): it
 * misinterprets `{...}` patterns in model output as tool-call boundaries
 * and tries to JSON-parse the contents, so notebook-anchor syntax
 * (`{#plan-a-step-1}`) trips it and gets rejected as "Invalid function
 * calling output." We don't have a clean signal for "is this model
 * behind a buggy litellm adapter," so we approximate it by detecting
 * Llama-4 in the model id and suppressing anchor guidance for the whole
 * family. Trade-offs:
 *   - False positive (Llama-4 on a non-buggy adapter): the model loses
 *     anchor guidance and references steps by "Plan A step 2" instead;
 *     no functional regression.
 *   - False negative (some other model behind the same buggy proxy):
 *     would re-surface "Invalid function calling output" -- not seen in
 *     the matrix today.
 *   - Init-gate parser accepts anchors when present regardless of which
 *     prompt path ran, so swapping providers mid-project is fail-soft.
 */
function isLlama4Family(model: { id?: string; provider?: string } | undefined): boolean {
  if (!model) return false;
  const id = (model.id ?? "").toLowerCase();
  return /llama-?4|maverick|scout/.test(id);
}

/**
 * The text of the most recent user message: a plain string or an array of
 * content blocks.
 */
function lastUserText(messages: readonly { role: string; content?: unknown }[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== "user") continue;
    if (typeof msg.content === "string") return msg.content;
    if (!Array.isArray(msg.content)) return "";
    return msg.content
      .filter(
        (c): c is { type: string; text: string } =>
          !!c &&
          typeof c === "object" &&
          (c as { type?: unknown }).type === "text" &&
          typeof (c as { text?: unknown }).text === "string",
      )
      .map((c) => c.text)
      .join("\n");
  }
  return "";
}

export function setupContextInjection(pi: ExtensionAPI): void {
  pi.on("before_agent_start", async (_event, ctx) => {
    // Orbit resumes the newest session on first launch, so an upgrading user's first session is
    // an MCP-era one. Read from the branch each turn rather than on session_start, so a resume,
    // a new session and a tree move all land without another handler; the old entries never
    // leave a branch, so the answer (and the cached prefix) holds for the session.
    const legacyTranscript = transcriptUsesLegacyGalaxyNames(branchOf(ctx));
    // The system prompt is sent as one cached block (Anthropic cache_control
    // sits on the whole system text). Anything that changes turn-to-turn busts
    // that cache for the entire ~8K-token prefix. So the blocks below stay
    // stable within a session — they only change on model/connection/config
    // switches. The live notebook excerpt and Galaxy page binding are NOT here:
    // they mutate on nearly every turn (checkbox flips, invocation polls), so
    // they ride a transient `context`-event message below the cache breakpoint
    // (see the pi.on("context") handler) instead of busting the cached prefix.
    // The live activity tail was likewise dropped; it stays in the Activity pane.
    const omitAnchors = isLlama4Family(ctx.model);
    const compact = isCompactContextWindow(ctx.model?.contextWindow);
    if (capabilityProfile().deferredTools === true) {
      // Activate late-registered deferred tools (such as async MCP tools that finish
      // connecting after session_start) before Pi freezes the turn's tool loadout.
      syncSessionDeferredTools(pi, { fallbackOnly: true });
    }
    const hasToolSearch =
      typeof pi.getAllTools === "function" ? hasUsableToolSearch(pi.getAllTools()) : undefined;
    for (const notice of takeShadowNotices(discoverInstructionFiles())) {
      ctx.ui.notify(notice, "info");
    }
    const systemPrompt = [
      buildActiveModelBlock(),
      buildTesterIdBlock(),
      buildCurrentDateBlock(),
      buildOperatingDisciplineBlock({ compact }),
      buildVerificationDisciplineBlock({ compact }),
      buildPlanConventionBlock({ omitAnchors, compact }),
      buildParameterReviewBlock({ compact }),
      buildChatFormattingBlock({ compact }),
      buildNotebookWriteBlock({ compact }),
      buildExecutionModeBlock(),
      buildReadOnlyGalaxyBlock(),
      buildGalaxyContextBlock({ legacyTranscript, compact }),
      buildDeferredToolsBlock({ hasToolSearch }),
      galaxyRecoveryGuidance(galaxyToolFamily()),
      galaxyPollGuidance(galaxyToolFamily()),
      buildSkillsContext(),
      buildLocalEnvContext(ctx.cwd, { compact }),
      buildNoLocalShellBlock(),
      buildTeamDispatchContext(),
      buildSessionIndexContext(),
      // Last on purpose: the user's OWN preferences read inside the frame of
      // everything above, and last position in the cached prefix earns the most
      // attention. Only the global file gets this slot -- a workspace LOOM.md
      // travels with the directory and rides the lower-authority context
      // channel below instead.
      buildUserInstructionsBlock(),
    ]
      .filter(Boolean)
      .join("\n");

    // Refresh skill catalogs in the background so new/edited upstream skills
    // appear next session. Non-blocking: this turn already rendered from cache.
    void backgroundRefreshSkills();

    return { systemPrompt };
  });

  // Inject the live notebook excerpt + page binding as a transient, non-persisted
  // message rebuilt before every LLM call. Keeps it current without busting the
  // cached system prompt; convertToLlm renders a role:"custom" message as a user
  // text message, so the model still sees current project state each turn.
  pi.on("context", async (event, ctx) => {
    const filtered = event.messages.filter(
      (m) =>
        !(
          m.role === "custom" &&
          (m.customType === ORBIT_NOTEBOOK_CONTEXT_TYPE ||
            m.customType === ORBIT_WORKSPACE_INSTRUCTIONS_TYPE ||
            m.customType === ORBIT_LESSONS_CONTEXT_TYPE)
        ),
    );
    const readOnlyTools = new Set<string>();
    const nonReadOnlyTools = new Set<string>();
    if (typeof pi.getAllTools === "function") {
      for (const t of pi.getAllTools()) {
        if (t.annotations?.readOnlyHint === true) readOnlyTools.add(t.name);
        else if (t.annotations?.readOnlyHint === false) nonReadOnlyTools.add(t.name);
      }
    }
    const { messages } = clearStaleToolResults(filtered, {
      contextWindowTokens: ctx?.model?.contextWindow,
      ...(readOnlyTools.size > 0 ? { readOnlyTools } : {}),
      ...(nonReadOnlyTools.size > 0 ? { nonReadOnlyTools } : {}),
    });

    // Insert project-data messages just BEFORE the current user turn rather
    // than at the very end. This content is agent-writable or arrives with the
    // project directory, so it must not occupy the final, highest-attention
    // slot where a model is most prone to treat it as the operative
    // instruction -- the user's actual request stays last. Falls back to
    // appending when there's no user turn yet.
    const insert = (customType: string, content: string) => {
      const msg = {
        role: "custom" as const,
        customType,
        content,
        display: false,
        timestamp: Date.now(),
      };
      let lastUser = -1;
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === "user") {
          lastUser = i;
          break;
        }
      }
      if (lastUser === -1) messages.push(msg);
      else messages.splice(lastUser, 0, msg);
    };

    // Lessons first, furthest from the user's turn: an index of titles written
    // by other people is the weakest claim on attention of the three.
    const lessons = await buildReproductionLessonsContext(lastUserText(messages));
    if (lessons) insert(ORBIT_LESSONS_CONTEXT_TYPE, lessons);

    // Workspace LOOM.md next, so the notebook -- and then the user's own turn
    // -- sit closer to the end than anything a cloned folder shipped.
    const workspace = buildWorkspaceInstructionsContext();
    if (workspace) insert(ORBIT_WORKSPACE_INSTRUCTIONS_TYPE, workspace);

    const live = await buildLiveNotebookContext();
    if (live) insert(ORBIT_NOTEBOOK_CONTEXT_TYPE, live);

    return { messages };
  });

  // Reflect Galaxy connection state in the status bar after each turn.
  pi.on("turn_end", async (_event, ctx) => {
    const { url: galaxyUrl, apiKey } = galaxyCredentials();
    const connected = Boolean(galaxyUrl && apiKey);
    const text = connected ? `🟢 Galaxy: ${galaxyUrl || "connected"}` : "⚪ Local-only";
    ctx.ui.setStatus("galaxy-plan", text);
  });
}

/**
 * Connection status as a list of lines, suitable for /status output.
 */
export function formatConnectionStatus(_ctx: ExtensionContext): string[] {
  const state = getState();
  const { url: galaxyUrl, apiKey } = galaxyCredentials();
  const connected = Boolean(galaxyUrl && apiKey);

  const lines: string[] = [];
  if (connected) {
    lines.push(`🟢 Galaxy: ${galaxyUrl || "connected"}`);
    if (state.currentHistoryId) {
      lines.push(`   History: ${state.currentHistoryId}`);
    }
  } else {
    lines.push("⚪ Galaxy: not connected");
    lines.push("   Use /connect to set up credentials");
  }
  return lines;
}
