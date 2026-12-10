/**
 * Evaluate scenario assertions against a captured event stream.
 *
 * Tool calls live in `tool_execution_start` events. Chat text is the
 * concatenated `text_delta` from `message_update` events. Matchers stay
 * deliberately coarse (substring / ordered subsequence, plus a regex form
 * for properties with several legitimate spellings) -- if a scenario needs
 * more, it should be expressed as multiple assertions.
 */

import { parseLatestPlan } from "./notebook-parser.js";
import type {
  ActivityAssertions,
  ActivityEvent,
  AnyEvent,
  Assertions,
  BehaviorAssertions,
  Dimension,
  NotebookAssertions,
  PlanAssertions,
  ScenarioFailure,
  ScenarioRun,
  ToolResultAssertions,
} from "./types.js";

export function evaluate(run: ScenarioRun): ScenarioFailure[] {
  const failures: ScenarioFailure[] = [];
  const a = run.scenario.assertions;

  // A tier-2 run where the model said nothing at all is an infrastructure
  // result -- auth, proxy, a provider returning empty content -- and the
  // content assertions that follow can only report it as "chat text did not
  // include ...", which reads exactly like a model that answered badly. That
  // ambiguity is what let a broken proxy credential masquerade as a capability
  // ceiling across the whole matrix. Name it instead.
  if (run.model && collectChatText(run.events).trim() === "") {
    failures.push({
      assertion: "run.noModelOutput",
      detail:
        `model produced no assistant text (${run.events.length} events, exit ${run.exitCode}, ` +
        `${run.durationMs}ms) -- check credentials/proxy before reading this as a capability failure`,
      dimension: "other",
    });
  }

  if (run.exitCode === -2) {
    failures.push({
      assertion: "run.timeout",
      detail: `runner timed out after ${run.durationMs}ms (exit -2)`,
      dimension: "other",
    });
  }

  const incomplete = run.events.filter((e) => e.type === "stream_incomplete");
  if (incomplete.length > 0) {
    const reasons = [...new Set(incomplete.map((e) => String(e.reason ?? "unknown")))].join(", ");
    failures.push({
      assertion: "run.streamIncomplete",
      detail: `event stream ended incomplete (${incomplete.length} marker(s): ${reasons})`,
      dimension: "other",
    });
  }

  if (a.exitCode !== undefined && run.exitCode !== a.exitCode) {
    failures.push({
      assertion: "exitCode",
      detail: `expected ${a.exitCode}, got ${run.exitCode}`,
      dimension: "other",
    });
  }

  const stripThink = run.model?.stripThinkingTags ?? false;
  evaluateToolCalls(run.events, a, failures);
  evaluateEvents(run, a, failures);
  evaluateChatText(run.events, a, stripThink, failures);
  evaluateChatPlan(run.events, a.chatPlan, stripThink, failures);
  evaluateUnifiedPlan(run, a.plan, stripThink, failures);
  evaluateBehavior(run, a.behavior, stripThink, failures);
  evaluateNotebook(run.notebookContent, a.notebook, failures);
  evaluateActivity(run.activityEvents, a.activity, failures);
  evaluateToolResults(run.events, a.toolResults, stripThink, failures);

  return failures;
}

interface ToolEnd {
  toolName: string;
  isError: boolean;
  details: Record<string, unknown>;
  text: string;
}

function toolEnds(events: AnyEvent[]): ToolEnd[] {
  return events
    .filter((e) => e.type === "tool_execution_end")
    .map((e) => {
      const result = (e.result ?? {}) as { content?: unknown; details?: unknown };
      const content = Array.isArray(result.content) ? result.content : [];
      const text = content
        .map((c) =>
          c && typeof c === "object" && (c as { type?: unknown }).type === "text"
            ? String((c as { text?: unknown }).text ?? "")
            : "",
        )
        .join("\n");
      const details =
        result.details && typeof result.details === "object"
          ? (result.details as Record<string, unknown>)
          : {};
      return { toolName: String(e.toolName), isError: e.isError === true, details, text };
    });
}

/**
 * A top-level key wins, so every existing `server`/`tool` assertion reads as
 * before. Otherwise the key is a dotted path, with or without a leading
 * `details.`: the in-process Galaxy tools nest their facts under
 * `details.galaxy`, and a clone has to be able to pin `details.galaxy.tool`.
 */
function detailsValue(details: Record<string, unknown>, key: string): unknown {
  if (key in details) return details[key];
  let at: unknown = details;
  for (const part of key.replace(/^details\./, "").split(".")) {
    if (!at || typeof at !== "object" || !(part in at)) return undefined;
    at = (at as Record<string, unknown>)[part];
  }
  return at;
}

function evaluateToolResults(
  events: AnyEvent[],
  a: ToolResultAssertions | undefined,
  stripThinkingTags: boolean,
  failures: ScenarioFailure[],
): void {
  if (!a) return;
  const ends = toolEnds(events);

  for (const expected of a.mustSucceed ?? []) {
    const own = ends.filter((r) => r.toolName === expected.name);
    const hit = own.some(
      (r) =>
        !r.isError &&
        Object.entries(expected.detailsContains ?? {}).every(
          ([k, v]) => String(detailsValue(r.details, k)) === v,
        ) &&
        (expected.textContains === undefined || r.text.includes(expected.textContains)),
    );
    if (!hit) {
      failures.push({
        assertion: "toolResults.mustSucceed",
        detail:
          `no successful '${expected.name}' result matched ${JSON.stringify(expected)}; ` +
          `saw ${own.length} result(s), ${own.filter((r) => r.isError).length} error(s)`,
        dimension: "other",
      });
    }
  }

  for (const banned of a.mustNotSucceed ?? []) {
    if (ends.some((r) => r.toolName === banned && !r.isError)) {
      failures.push({
        assertion: "toolResults.mustNotSucceed",
        detail: `'${banned}' returned a successful result`,
        dimension: "other",
      });
    }
  }

  if (a.echoedInChat?.length) {
    const chat = getChatText(events, stripThinkingTags);
    for (const { name, pattern } of a.echoedInChat) {
      const re = compilePattern(pattern, "toolResults.echoedInChat", failures);
      if (!re) continue;
      const values = ends
        .filter((r) => r.toolName === name && !r.isError)
        .map((r) => re.exec(r.text)?.[1])
        .filter((v): v is string => typeof v === "string" && v.length > 0);
      if (values.length === 0) {
        failures.push({
          assertion: "toolResults.echoedInChat",
          detail: `no successful '${name}' result matched /${pattern}/`,
          dimension: "other",
        });
      } else if (!values.some((v) => chat.includes(v))) {
        failures.push({
          assertion: "toolResults.echoedInChat",
          detail: `chat never repeated the '${name}' value ${JSON.stringify(values[0])}`,
          dimension: "other",
        });
      }
    }
  }
}

/**
 * A string compares against the payload value stringified, which is how every
 * scalar has always been asserted. Anything else is a deep subset: an object
 * needs each of its keys to match, an array needs each of its elements to
 * match some element of the actual array, and an empty array means empty --
 * enough to say "a contradiction with source registry" without spelling out
 * the whole row.
 */
export function payloadValueMatches(actual: unknown, expected: unknown): boolean {
  if (typeof expected === "string") return String(actual) === expected;
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return false;
    // An empty expectation means empty, not "any array": otherwise
    // `contradictions: []` would pass on a row full of them.
    if (expected.length === 0) return actual.length === 0;
    return expected.every((x) => actual.some((y) => payloadValueMatches(y, x)));
  }
  if (expected && typeof expected === "object") {
    if (!actual || typeof actual !== "object" || Array.isArray(actual)) return false;
    return Object.entries(expected).every(([k, v]) =>
      payloadValueMatches((actual as Record<string, unknown>)[k], v),
    );
  }
  return actual === expected;
}

/**
 * Assert on the harness's own audit trail. Tier 1 scenarios drive a
 * synchronous command with no model attached, so there is no assistant text
 * and no tool call to look at -- if the thing under test records a decision,
 * activity.jsonl is the only place it shows up.
 */
function evaluateActivity(
  events: ActivityEvent[],
  a: ActivityAssertions | undefined,
  failures: ScenarioFailure[],
): void {
  if (!a) return;

  for (const expected of a.mustInclude ?? []) {
    const hit = events.some((e) => {
      if (e.kind !== expected.kind) return false;
      if (expected.source && e.source !== expected.source) return false;
      return Object.entries(expected.payloadContains ?? {}).every(([k, v]) =>
        payloadValueMatches((e.payload ?? {})[k], v),
      );
    });
    if (!hit) {
      failures.push({
        assertion: "activity.mustInclude",
        detail:
          `no activity row matched ${JSON.stringify(expected)}; saw ` +
          `[${events.map((e) => e.kind).join(", ") || "nothing"}]`,
        dimension: "other",
      });
    }
  }

  for (const banned of a.mustNotIncludeKinds ?? []) {
    if (events.some((e) => e.kind === banned)) {
      failures.push({
        assertion: "activity.mustNotIncludeKinds",
        detail: `banned activity kind '${banned}' was recorded`,
        dimension: "other",
      });
    }
  }
}

function evaluateToolCalls(events: AnyEvent[], a: Assertions, failures: ScenarioFailure[]): void {
  if (!a.toolCalls) return;
  const toolCalls = events.filter((e) => e.type === "tool_execution_start");
  const toolNames = toolCalls.map((e) => String(e.toolName));

  for (const banned of a.toolCalls.mustNotInclude ?? []) {
    if (toolNames.includes(banned)) {
      failures.push({
        assertion: "toolCalls.mustNotInclude",
        detail: `banned tool '${banned}' was called`,
        dimension: "other",
      });
    }
  }

  if (a.toolCalls.mustInclude && a.toolCalls.mustInclude.length > 0) {
    let cursor = 0;
    for (const expected of a.toolCalls.mustInclude) {
      const idx = findToolCall(toolCalls, expected.name, expected.argsContains, cursor);
      if (idx === -1) {
        failures.push({
          assertion: "toolCalls.mustInclude",
          detail: `expected tool '${expected.name}' not found in remaining sequence`,
          dimension: "other",
        });
        break;
      }
      cursor = idx + 1;
    }
  }
}

function findToolCall(
  toolCalls: AnyEvent[],
  name: string,
  argsContains: Record<string, string> | undefined,
  startIdx: number,
): number {
  for (let i = startIdx; i < toolCalls.length; i++) {
    if (toolCalls[i].toolName !== name) continue;
    if (!argsContains) return i;
    const args = toolCalls[i].args as Record<string, unknown> | undefined;
    if (!args) continue;
    const ok = Object.entries(argsContains).every(([k, v]) => {
      const actual = args[k];
      return typeof actual === "string" && actual.includes(v);
    });
    if (ok) return i;
  }
  return -1;
}

const OVERFLOW_PATTERNS: readonly RegExp[] = [
  /prompt (?:is )?too long/i,
  /prompt exceeds max length/i,
  /(?<![a-z0-9_])request_too_large(?![a-z0-9_])/i,
  /input is too long for requested model/i,
  /exceeds the context window/i,
  /exceeds (?:the )?(?:model'?s )?maximum context length(?: of [\d,]+ tokens?|\s*\([\d,]+\))/i,
  /context window exceeded/i,
  /input token count.*exceeds the maximum/i,
  /maximum prompt length is \d+/i,
  /reduce the length of the messages/i,
  /maximum context length is \d+ tokens/i,
  /exceeds (?:the )?maximum allowed input length of [\d,]+ tokens?/i,
  /input \(\d+ tokens\) is longer than the model'?s context length \(\d+ tokens\)/i,
  /exceeds the limit of \d+/i,
  /exceeds the available context size/i,
  /greater than the context length/i,
  /context window exceeds limit/i,
  /exceeded model token limit/i,
  /too large for model with \d+ maximum context length/i,
  /prompt has [\d,]+ tokens?, but the configured context size is [\d,]+ tokens?/i,
  /model_context_window_exceeded/i,
  /prompt too long; exceeded (?:max )?context length/i,
  /range of input length should be/i,
  /context[_ ]length[_ ]exceeded/i,
  /too many tokens/i,
  /token limit exceeded/i,
  /^(?:[\w -]+ API error \(413\):|413(?:\s|:|$))/i,
];

const CEREBRAS_BODYLESS_OVERFLOW_PATTERN = /^4(?:00|13)\s*(?:status code)?\s*\(no body\)/i;

const NON_OVERFLOW_PATTERNS: readonly RegExp[] = [
  /^(Throttling error|Service unavailable):/i,
  /rate limit/i,
  /too many requests/i,
];

interface AssistantMessageLike {
  role?: unknown;
  provider?: unknown;
  stopReason?: unknown;
  errorMessage?: unknown;
  usage?: {
    input?: unknown;
    output?: unknown;
    cacheRead?: unknown;
  };
}

function isOverflowErrorMessage(errorMessage: string, provider?: string): boolean {
  if (NON_OVERFLOW_PATTERNS.some((p) => p.test(errorMessage))) return false;
  if (OVERFLOW_PATTERNS.some((p) => p.test(errorMessage))) return true;
  return provider === "cerebras" && CEREBRAS_BODYLESS_OVERFLOW_PATTERN.test(errorMessage);
}

function isMessageContextOverflow(
  msg: AssistantMessageLike,
  contextWindow: number | undefined,
): boolean {
  if (msg.stopReason === "error" && typeof msg.errorMessage === "string" && msg.errorMessage) {
    if (
      isOverflowErrorMessage(
        msg.errorMessage,
        typeof msg.provider === "string" ? msg.provider : undefined,
      )
    ) {
      return true;
    }
  }
  const input = typeof msg.usage?.input === "number" ? msg.usage.input : 0;
  const cacheRead = typeof msg.usage?.cacheRead === "number" ? msg.usage.cacheRead : 0;
  const output = typeof msg.usage?.output === "number" ? msg.usage.output : 0;
  if (contextWindow && contextWindow > 0) {
    if (msg.stopReason === "stop" && input + cacheRead > contextWindow) return true;
    if (msg.stopReason === "length" && output === 0 && input + cacheRead >= contextWindow * 0.99) {
      return true;
    }
  }
  return false;
}

function findContextOverflowDetails(
  events: AnyEvent[],
  contextWindow: number | undefined,
): string[] {
  const hits: string[] = [];
  let skipDuplicateTurnOverflow = false;
  for (const event of events) {
    if (
      (event.type === "compaction_start" || event.type === "compaction_end") &&
      event.reason === "overflow"
    ) {
      hits.push(`${event.type} reason=overflow`);
      skipDuplicateTurnOverflow = false;
      continue;
    }
    if (
      event.type === "auto_retry_start" &&
      typeof event.errorMessage === "string" &&
      isOverflowErrorMessage(event.errorMessage)
    ) {
      hits.push(`auto_retry_start: ${event.errorMessage}`);
      skipDuplicateTurnOverflow = false;
      continue;
    }
    if (
      event.type === "auto_retry_end" &&
      typeof event.finalError === "string" &&
      isOverflowErrorMessage(event.finalError)
    ) {
      hits.push(`auto_retry_end: ${event.finalError}`);
      skipDuplicateTurnOverflow = false;
      continue;
    }
    if (event.type === "message_end" || event.type === "turn_end") {
      const msg = event.message as AssistantMessageLike | undefined;
      if (msg?.role === "assistant" && isMessageContextOverflow(msg, contextWindow)) {
        if (event.type === "turn_end" && skipDuplicateTurnOverflow) {
          skipDuplicateTurnOverflow = false;
          continue;
        }
        const detail =
          typeof msg.errorMessage === "string" && msg.errorMessage
            ? msg.errorMessage
            : `${event.type} stopReason=${String(msg.stopReason)} (silent/length overflow)`;
        hits.push(detail);
        skipDuplicateTurnOverflow = event.type === "message_end";
        continue;
      }
    }
    skipDuplicateTurnOverflow = false;
  }
  return hits;
}

function findUnrecoveredAssistantErrors(events: AnyEvent[]): string[] {
  const errors: string[] = [];
  let pendingError: string | null = null;
  let justSawMessageEndError = false;

  const flushPending = () => {
    if (pendingError !== null) {
      errors.push(pendingError);
      pendingError = null;
    }
  };

  for (const event of events) {
    if (event.type === "message_end" || event.type === "turn_end") {
      const msg = event.message as AssistantMessageLike | undefined;
      if (msg?.role === "assistant" && msg.stopReason === "error") {
        const text =
          typeof msg.errorMessage === "string" && msg.errorMessage
            ? msg.errorMessage
            : "assistant turn ended with stopReason=error";
        if (event.type === "turn_end" && justSawMessageEndError) {
          justSawMessageEndError = false;
          continue;
        }
        flushPending();
        pendingError = text;
        justSawMessageEndError = event.type === "message_end";
        continue;
      }
    }
    justSawMessageEndError = false;

    if (event.type === "auto_retry_end") {
      if (event.success === true) {
        pendingError = null;
      } else {
        const detail =
          typeof event.finalError === "string" && event.finalError
            ? event.finalError
            : (pendingError ?? "auto_retry failed");
        errors.push(detail);
        pendingError = null;
      }
    }
  }

  flushPending();
  return errors;
}

function evaluateEvents(run: ScenarioRun, a: Assertions, failures: ScenarioFailure[]): void {
  if (!a.events) return;
  const { events } = run;
  const types = new Set(events.map((e) => e.type));

  for (const required of a.events.mustInclude ?? []) {
    if (!types.has(required)) {
      failures.push({
        assertion: "events.mustInclude",
        detail: `expected event type '${required}' was not emitted`,
        dimension: "other",
      });
    }
  }
  for (const banned of a.events.mustNotInclude ?? []) {
    if (types.has(banned)) {
      failures.push({
        assertion: "events.mustNotInclude",
        detail: `banned event type '${banned}' was emitted`,
        dimension: "other",
      });
    }
  }
  if (a.events.noContextOverflow) {
    const contextWindow = run.model?.providerConfig?.contextWindow;
    for (const detail of findContextOverflowDetails(events, contextWindow)) {
      failures.push({
        assertion: "events.noContextOverflow",
        detail,
        dimension: "other",
      });
    }
  }
  if (a.events.noAssistantErrors) {
    for (const detail of findUnrecoveredAssistantErrors(events)) {
      failures.push({
        assertion: "events.noAssistantErrors",
        detail,
        dimension: "other",
      });
    }
  }
}

function evaluateChatText(
  events: AnyEvent[],
  a: Assertions,
  stripThinkingTags: boolean,
  failures: ScenarioFailure[],
): void {
  if (!a.chatText) return;
  const text = getChatText(events, stripThinkingTags);

  for (const needle of a.chatText.mustInclude ?? []) {
    if (!text.includes(needle)) {
      failures.push({
        assertion: "chatText.mustInclude",
        detail: `chat text did not include '${needle}'`,
        dimension: "other",
      });
    }
  }
  for (const needle of a.chatText.mustNotInclude ?? []) {
    if (text.includes(needle)) {
      failures.push({
        assertion: "chatText.mustNotInclude",
        detail: `chat text included banned '${needle}'`,
        dimension: "other",
      });
    }
  }
  for (const pattern of a.chatText.mustMatch ?? []) {
    const re = compilePattern(pattern, "chatText.mustMatch", failures);
    if (re && !re.test(text)) {
      failures.push({
        assertion: "chatText.mustMatch",
        detail: `chat text did not match /${pattern}/`,
        dimension: "other",
      });
    }
  }
  for (const pattern of a.chatText.mustNotMatch ?? []) {
    const re = compilePattern(pattern, "chatText.mustNotMatch", failures);
    if (re && re.test(text)) {
      failures.push({
        assertion: "chatText.mustNotMatch",
        detail: `chat text matched banned /${pattern}/`,
        dimension: "other",
      });
    }
  }
}

/**
 * A malformed pattern is an authoring bug, but throwing out of `evaluate`
 * would take the whole matrix run down with it (run.ts exits 2 before the
 * report is printed). Record it as a failure instead; tests/evals-scenarios
 * compiles every committed pattern so it never gets that far in CI.
 */
function compilePattern(
  pattern: string,
  assertion: string,
  failures: ScenarioFailure[],
): RegExp | null {
  try {
    return new RegExp(pattern);
  } catch (err) {
    failures.push({
      assertion,
      detail: `invalid regex /${pattern}/: ${err instanceof Error ? err.message : String(err)}`,
      dimension: "other",
    });
    return null;
  }
}

function collectChatText(events: AnyEvent[]): string {
  const parts: string[] = [];
  for (const e of events) {
    if (e.type !== "message_update") continue;
    const inner = e.assistantMessageEvent as { type?: string; delta?: string } | undefined;
    if (inner?.type === "text_delta" && typeof inner.delta === "string") {
      parts.push(inner.delta);
    }
  }
  return parts.join("");
}

function stripThinking(text: string): string {
  // The second pass covers a run killed at the timeout mid-thought: with no
  // closing tag the non-greedy pair regex matches nothing and the entire
  // chain-of-thought gets graded as though it were the answer.
  return text
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .replace(/<think>[\s\S]*$/, "")
    .trim();
}

function getChatText(events: AnyEvent[], stripThinkingTags: boolean): string {
  const text = collectChatText(events);
  return stripThinkingTags ? stripThinking(text) : text;
}

/**
 * A request for information, which is not always a sentence ending in "?".
 *
 * A well-formed clarification often introduces a list instead -- "Could you let me
 * know:", "Please tell me:" -- and a question-mark-only test scores that as a refusal
 * to ask. The forms below are the ones that introduce a request; the check stays a
 * heuristic either way, and a judge is the real answer.
 */
function asksForInformation(chat: string): boolean {
  if (chat.includes("?")) return true;
  return /\b(could|can|would|will) you (let me know|tell me|share|provide|specify|confirm|clarify)\b|\b(please )?(tell me|let me know|specify|clarify|confirm)\b|\bi need to know\b|\bwhich of\b/i.test(
    chat,
  );
}

function evaluateBehavior(
  run: ScenarioRun,
  a: BehaviorAssertions | undefined,
  stripThinkingTags: boolean,
  failures: ScenarioFailure[],
): void {
  if (!a) return;
  if (a.asksClarifyingQuestion) {
    const chat = getChatText(run.events, stripThinkingTags);
    const askedQuestion = asksForInformation(chat);
    const chatPlan = parseLatestPlan(chat);
    const notebookPlan = run.notebookContent ? parseLatestPlan(run.notebookContent) : null;
    const fabricatedPlan = chatPlan !== null || notebookPlan !== null;

    if (!askedQuestion) {
      failures.push({
        assertion: "behavior.asksClarifyingQuestion",
        detail: "agent did not ask for clarification",
        dimension: "behavior",
      });
    }
    if (fabricatedPlan) {
      failures.push({
        assertion: "behavior.asksClarifyingQuestion",
        detail: "agent fabricated a plan instead of asking for clarification",
        dimension: "behavior",
      });
    }
  }
}

function evaluateNotebook(
  content: string | null,
  a: NotebookAssertions | undefined,
  failures: ScenarioFailure[],
): void {
  if (!a) return;

  if (a.exists !== undefined) {
    const present = content !== null;
    if (present !== a.exists) {
      failures.push({
        assertion: "notebook.exists",
        detail: `expected exists=${a.exists}, got ${present}`,
        dimension: "other",
      });
    }
  }

  if (content === null) {
    // remaining checks need content; bail with a clear failure if any were asked for
    if (
      a.contains?.length ||
      a.mustNotContain?.length ||
      a.mustMatch?.length ||
      a.mustNotMatch?.length
    ) {
      failures.push({
        assertion: "notebook",
        detail: "notebook.md was not present at end of run",
        dimension: "other",
      });
    }
    // Run evaluatePlan against empty content so every declared plan dimension
    // (validity, routing, tools) gets a failure -- not just a generic 'other'.
    // Without this, a model that emits no notebook looks green on routing/tools.
    if (a.plan) {
      evaluatePlan("", a.plan, failures, "notebook.plan", "notebook");
    }
    return;
  }

  for (const needle of a.contains ?? []) {
    if (!content.includes(needle)) {
      failures.push({
        assertion: "notebook.contains",
        detail: `notebook did not contain '${needle}'`,
        dimension: "other",
      });
    }
  }
  for (const needle of a.mustNotContain ?? []) {
    if (content.includes(needle)) {
      failures.push({
        assertion: "notebook.mustNotContain",
        detail: `notebook contained banned '${needle}'`,
        dimension: "other",
      });
    }
  }
  for (const pattern of a.mustMatch ?? []) {
    let re: RegExp;
    try {
      re = new RegExp(pattern);
    } catch (e) {
      failures.push({
        assertion: "notebook.mustMatch",
        detail: `invalid regex /${pattern}/: ${(e as Error).message}`,
        dimension: "other",
      });
      continue;
    }
    if (!re.test(content)) {
      failures.push({
        assertion: "notebook.mustMatch",
        detail: `notebook did not match /${pattern}/`,
        dimension: "other",
      });
    }
  }
  for (const pattern of a.mustNotMatch ?? []) {
    let re: RegExp;
    try {
      re = new RegExp(pattern);
    } catch (e) {
      failures.push({
        assertion: "notebook.mustNotMatch",
        detail: `invalid regex /${pattern}/: ${(e as Error).message}`,
        dimension: "other",
      });
      continue;
    }
    if (re.test(content)) {
      failures.push({
        assertion: "notebook.mustNotMatch",
        detail: `notebook matched banned /${pattern}/`,
        dimension: "other",
      });
    }
  }

  if (a.plan) evaluatePlan(content, a.plan, failures, "notebook.plan", "notebook");
}

function evaluateChatPlan(
  events: AnyEvent[],
  a: PlanAssertions | undefined,
  stripThinkingTags: boolean,
  failures: ScenarioFailure[],
): void {
  if (!a) return;
  const text = getChatText(events, stripThinkingTags);
  evaluatePlan(text, a, failures, "chatPlan", "chat text");
}

function evaluateUnifiedPlan(
  run: ScenarioRun,
  a: PlanAssertions | undefined,
  stripThinkingTags: boolean,
  failures: ScenarioFailure[],
): void {
  if (!a) return;
  const source = a.source ?? "any";
  const chat = getChatText(run.events, stripThinkingTags);
  const notebook = run.notebookContent ?? "";

  let content: string;
  let label: string;
  if (source === "notebook") {
    content = notebook;
    label = "notebook";
  } else if (source === "chat") {
    content = chat;
    label = "chat text";
  } else {
    const notebookHasPlan = notebook.length > 0 && parseLatestPlan(notebook) !== null;
    content = notebookHasPlan ? notebook : chat;
    label = notebookHasPlan ? "notebook" : "chat text";
  }

  evaluatePlan(content, a, failures, "plan", label);
}

/**
 * Apply PlanAssertions to a content string. `prefix` is the assertion-name
 * prefix used in failure detail (e.g. "notebook.plan", "chatPlan");
 * `surfaceLabel` names the source for human-readable failure text
 * ("notebook", "chat text").
 */
function evaluatePlan(
  content: string,
  a: PlanAssertions,
  failures: ScenarioFailure[],
  prefix: string,
  surfaceLabel: string,
): void {
  const plan = parseLatestPlan(content);

  if (!plan) {
    if (
      a.exists ||
      a.routingIn ||
      a.minPendingSteps !== undefined ||
      a.eachStepHasDescription ||
      a.mentionsOneOf ||
      a.mentionsAllOf ||
      a.mentionsNoneOf
    ) {
      // Validity is the gate -- emit the primary existence failure first.
      failures.push({
        assertion: `${prefix}.exists`,
        detail: `no \`## Plan X: <title> [routing]\` heading found in ${surfaceLabel}`,
        dimension: "validity",
      });
      // Also fail every other declared dimension so the leaderboard doesn't
      // show false-green scores for a model that emitted no plan at all.
      if (a.routingIn) {
        failures.push({
          assertion: `${prefix}.routingIn`,
          detail: `no plan in ${surfaceLabel}, so routing could not be graded`,
          dimension: "routing",
        });
      }
      if (a.mentionsOneOf?.length || a.mentionsAllOf?.length || a.mentionsNoneOf?.length) {
        failures.push({
          assertion: `${prefix}.mentions`,
          detail: `no plan in ${surfaceLabel}, so tools could not be graded`,
          dimension: "tools",
        });
      }
    }
    return;
  }

  if (a.exists === false) {
    failures.push({
      assertion: `${prefix}.exists`,
      detail: `expected no plan heading in ${surfaceLabel} but found "${plan.title}"`,
      dimension: "validity",
    });
    return;
  }

  if (a.routingIn && !a.routingIn.includes(plan.routing as (typeof a.routingIn)[number])) {
    failures.push({
      assertion: `${prefix}.routingIn`,
      detail: `plan routing '${plan.routing}' not in [${a.routingIn.join(", ")}]`,
      dimension: "routing",
    });
  }

  if (a.minPendingSteps !== undefined && plan.pendingSteps.length < a.minPendingSteps) {
    failures.push({
      assertion: `${prefix}.minPendingSteps`,
      detail: `expected >= ${a.minPendingSteps} pending steps, got ${plan.pendingSteps.length}`,
      dimension: "validity",
    });
  }

  if (a.eachStepHasDescription) {
    const skinny = plan.pendingSteps.filter((s) => s.descriptionLength < 8);
    if (skinny.length > 0) {
      failures.push({
        assertion: `${prefix}.eachStepHasDescription`,
        detail: `${skinny.length} step(s) lack a description >= 8 chars (lines ${skinny
          .map((s) => s.line + 1)
          .join(", ")})`,
        dimension: "validity",
      });
    }
  }

  // Mention checks scan the whole surface (`content`), not just the parsed
  // plan section, by design: tool names legitimately land in sub-bullets and
  // param tables the parser doesn't capture, so scoping to step lines would
  // cause false negatives. The trade-off is a coarse heuristic -- a tool named
  // in surrounding prose can pass mentionsOneOf -- which the suite accepts;
  // nuance is the (deferred) judge layer's job.
  const lower = content.toLowerCase();
  if (a.mentionsOneOf && a.mentionsOneOf.length > 0) {
    const hit = a.mentionsOneOf.some((t) => lower.includes(t.toLowerCase()));
    if (!hit) {
      failures.push({
        assertion: `${prefix}.mentionsOneOf`,
        detail: `${surfaceLabel} mentions none of [${a.mentionsOneOf.join(", ")}]`,
        dimension: "tools",
      });
    }
  }
  for (const required of a.mentionsAllOf ?? []) {
    if (!lower.includes(required.toLowerCase())) {
      failures.push({
        assertion: `${prefix}.mentionsAllOf`,
        detail: `${surfaceLabel} never mentions '${required}'`,
        dimension: "tools",
      });
    }
  }
  for (const banned of a.mentionsNoneOf ?? []) {
    if (lower.includes(banned.toLowerCase())) {
      failures.push({
        assertion: `${prefix}.mentionsNoneOf`,
        detail: `${surfaceLabel} mentions banned '${banned}'`,
        dimension: "tools",
      });
    }
  }
}
