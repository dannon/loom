/**
 * Shared types for Orbit's deterministic tutor step checker, GTN lesson generator,
 * and Orbit-in-Galaxy tutor mode.
 *
 * Pure TypeScript with zero Node-only imports so the exact same checker and
 * types run inside Orbit's server-side runner, browser worker, and CLI tools.
 */

export type SettingImportance = "required" | "notable" | "ignore";

export type OutputParserKind = "fastqc_data" | "cutadapt_report" | "kraken2_report" | "generic";

export type LessonStepKind = "tool" | "upload";

export interface LessonSetting {
  /** Nested Galaxy tool-form label path, outermost section/repeat to leaf label. */
  labelPath: string[];
  /** Expected value as written in the tutorial (normalized during comparison). */
  expectedValue: string;
  /** Instructor-reviewed importance; defaults to "notable" when auto-generated. */
  importance: SettingImportance;
  /** Optional instructor note explaining why this setting matters. */
  note?: string;
}

export interface LessonInputExpectation {
  /** Form label of the dataset or collection input parameter. */
  labelPath: string[];
  /** Raw input description from the tutorial prose (e.g. "Reads", "Cutadapt Read 1 Output"). */
  description: string;
  /** Whether the tutorial specifies a collection input. */
  isCollection: boolean;
}

export interface LessonQuestion {
  /** Clean question text from the tutorial's question box. */
  prompt: string;
  /** Optional author-written solution text for tutor guidance (never shown verbatim unprompted). */
  solution?: string;
}

export interface LessonStep {
  /** Stable slug ID within the lesson (e.g. "step-01-upload", "step-04-cutadapt"). */
  id: string;
  /** 1-based step index in the lesson. */
  index: number;
  /** Section heading under which this step appears in the tutorial. */
  section: string;
  /** Title from the tutorial's hands-on box. */
  title: string;
  /** Whether this step runs a Galaxy tool or uploads/imports data. */
  kind: LessonStepKind;
  /** Primary display name of the tool (e.g. "Cutadapt", "FASTQC"). */
  toolName?: string;
  /** Full Galaxy / ToolShed tool ID as pinned in the tutorial. */
  toolId?: string;
  /** Normalized tool repository/short name used for version-tolerant matching (e.g. "cutadapt"). */
  toolRepo?: string;
  /** Tool version pinned in the tutorial (reported as info on drift, never fails a check). */
  toolVersion?: string;
  /** Instructor-approved alternative tool repos that satisfy this step (e.g. ["trimmomatic", "fastp"]). */
  allowedAlternativeRepos?: string[];
  /** Expected dataset format(s) for upload steps (e.g. ["fastqsanger", "fastqsanger.gz"]). */
  expectedFormats?: string[];
  /** Dataset/collection inputs named in the hands-on box. */
  inputs: LessonInputExpectation[];
  /** Reviewed parameter expectations matched label-to-label against Galaxy's parameters_display. */
  settings: LessonSetting[];
  /** IDs of upstream lesson steps whose linked datasets are expected as inputs. */
  upstreamStepIds: string[];
  /** Text-report parser to apply to this step's output (never HTML). */
  outputParser: OutputParserKind;
  /** Tutorial question boxes associated with this step. */
  questions: LessonQuestion[];
  /** Instructor-added misconception notes for the tutor. */
  misconceptions?: string[];
}

export interface LessonSource {
  /** GTN topic slug (e.g. "sequence-analysis"). */
  topic: string;
  /** GTN tutorial slug (e.g. "quality-control"). */
  tutorial: string;
  /** Git commit SHA of galaxyproject/training-material this lesson was generated from. */
  gtnCommit: string;
  /** Optional relative workflow path(s) in the GTN tutorial directory (representative example). */
  workflows?: string[];
}

export interface LessonSpec {
  schemaVersion: 1;
  /** Unique lesson identifier (e.g. "gtn-sequence-analysis-quality-control"). */
  id: string;
  title: string;
  level?: string;
  timeEstimation?: string;
  objectives: string[];
  keyPoints: string[];
  source: LessonSource;
  /** Whether an instructor has reviewed and signed off on this generated lesson file. */
  reviewed: boolean;
  reviewedBy?: string;
  reviewedAt?: string;
  steps: LessonStep[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Galaxy read shapes (matching Galaxy's PROPOSE-tier REST APIs)
// ─────────────────────────────────────────────────────────────────────────────

export interface GalaxyDisplayParameter {
  text: string;
  depth: number;
  value?: unknown;
  notes?: string | null;
  error?: boolean;
}

export interface GalaxyJobParametersDisplay {
  parameters: GalaxyDisplayParameter[];
  has_parameter_errors?: boolean;
}

export interface GalaxyHistoryItem {
  id: string;
  hid: number;
  name: string;
  state: string;
  extension?: string;
  deleted?: boolean;
  purged?: boolean;
  visible?: boolean;
  history_content_type?: "dataset" | "dataset_collection";
  creating_job?: string | null;
  create_time?: string;
  update_time?: string;
}

export interface GalaxyDatasetDetails {
  id: string;
  hid?: number;
  name: string;
  state: string;
  extension?: string;
  history_id?: string;
  creating_job?: string | null;
  misc_info?: string | null;
  misc_blurb?: string | null;
  file_size?: number;
  purged?: boolean;
}

export interface GalaxyJobOutputRef {
  id: string;
  src?: string;
  uuid?: string;
}

export interface GalaxyJobSummary {
  id: string;
  tool_id: string;
  tool_version?: string;
  state: string;
  exit_code?: number | null;
  create_time?: string;
  update_time?: string;
  history_id?: string;
  stderr?: string | null;
  tool_stderr?: string | null;
  job_stderr?: string | null;
  inputs?: Record<string, { id?: string; src?: string }>;
  outputs?: Record<string, GalaxyJobOutputRef>;
}

export interface GalaxyProvenance {
  id?: string;
  job_id?: string;
  tool_id?: string;
  parameters?: Record<string, unknown>;
}

/** One node of the ordinary Galaxy tool form (`GET /api/tools/{id}?io_details=true`). */
export interface GalaxyToolInput {
  type?: string;
  name?: string;
  label?: string | null;
  /** Section and repeat heading, which is what tutorials quote. */
  title?: string | null;
  /** `[label, value, selected]` tuples, or nested objects for drill-down inputs. */
  options?: unknown;
  truevalue?: string | null;
  falsevalue?: string | null;
  /** Children of a section or repeat. */
  inputs?: GalaxyToolInput[];
  test_param?: GalaxyToolInput;
  cases?: { value?: unknown; inputs?: GalaxyToolInput[] }[];
}

export interface GalaxyToolForm {
  id: string;
  version?: string;
  name?: string;
  inputs?: GalaxyToolInput[];
}

/**
 * Minimal read-only Galaxy surface needed by the deterministic step checker and
 * link suggester. Every call maps directly to a PROPOSE-tier Galaxy REST route.
 */
export interface GalaxyReadClient {
  getHistoryContents(historyId: string): Promise<GalaxyHistoryItem[]>;
  getDataset(datasetId: string): Promise<GalaxyDatasetDetails>;
  getDatasetText(datasetId: string): Promise<string>;
  getProvenance(historyId: string, datasetId: string): Promise<GalaxyProvenance | null>;
  /** Without `inputs` and `outputs`: Galaxy only gives those for a single job. */
  listJobs(historyId: string): Promise<GalaxyJobSummary[]>;
  getJob(jobId: string): Promise<GalaxyJobSummary>;
  getJobParametersDisplay(jobId: string): Promise<GalaxyJobParametersDisplay>;
  /** Optional: without it, settings that need the form to interpret are `not_checkable`. */
  getTool?(toolId: string, toolVersion?: string): Promise<GalaxyToolForm>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Checker verdicts, links, and instructor condensed view
// ─────────────────────────────────────────────────────────────────────────────

export type CriterionStatus = "matched" | "differs" | "not_checkable";

export type StepVerdictStatus = "matched" | "differs" | "not_checkable" | "failed_job" | "unlinked";

export interface CriterionVerdict {
  kind: "tool" | "setting" | "input" | "format";
  label: string;
  status: CriterionStatus;
  expected?: string;
  actual?: string;
  /** Informational detail (e.g. tool version drift, or why a label could not be checked). */
  note?: string;
}

export interface FastqcMetrics {
  kind: "fastqc_data";
  totalSequences?: number;
  sequenceLength?: string;
  percentGc?: number;
  encoding?: string;
  modules: Record<string, "pass" | "warn" | "fail">;
  passCount: number;
  warnCount: number;
  failCount: number;
}

export interface CutadaptMetrics {
  kind: "cutadapt_report";
  paired: boolean;
  totalReadsOrPairs?: number;
  readsWithAdaptersPercent?: number;
  read1WithAdapterPercent?: number;
  read2WithAdapterPercent?: number;
  qualityTrimmedBp?: number;
  qualityTrimmedPercent?: number;
  tooShortPercent?: number;
  writtenPercent?: number;
}

export interface Kraken2TaxonSummary {
  percent: number;
  cladeFragments: number;
  rank: string;
  taxId: number;
  name: string;
}

export interface Kraken2Metrics {
  kind: "kraken2_report";
  unclassifiedPercent?: number;
  unclassifiedFragments?: number;
  classifiedPercent?: number;
  classifiedFragments?: number;
  topDomains: Kraken2TaxonSummary[];
  topGenera: Kraken2TaxonSummary[];
  topSpecies: Kraken2TaxonSummary[];
}

export type ParsedOutputMetrics = FastqcMetrics | CutadaptMetrics | Kraken2Metrics;

export interface StepLink {
  stepId: string;
  datasetId: string;
  datasetHid?: number;
  datasetName?: string;
  linkedAt: string;
}

export interface StepVerdict {
  stepId: string;
  stepTitle: string;
  status: StepVerdictStatus;
  datasetId: string;
  datasetName: string;
  datasetHid?: number;
  jobId?: string;
  jobState?: string;
  toolId?: string;
  toolVersion?: string;
  criteria: CriterionVerdict[];
  outputMetrics?: ParsedOutputMetrics;
  /** Informational notes (version drift, lineage notes, parser notes). */
  notes: string[];
  /** Instructor-reviewed questions attached to this step for the tutor to use. */
  questions: LessonQuestion[];
  misconceptions?: string[];
  checkedAt: string;
}

export interface SuggestedLink {
  stepId: string;
  stepTitle: string;
  datasetId: string;
  datasetHid: number;
  datasetName: string;
  jobId?: string;
  toolId?: string;
  confidence: "high" | "medium";
  reason: string;
}

export interface CondensedHistoryRow {
  stepIndex: number;
  stepId: string;
  stepTitle: string;
  status: StepVerdictStatus;
  datasetLabel?: string;
  toolSummary?: string;
  differences: string[];
  metricsSummary?: string;
}

export interface TutorGtnResult {
  id: string;
  title: string;
  url: string;
  excerpt: string;
  /** Combined title + objectives + questions + key points for failed-job tool relevance checks. */
  about?: string;
  topic?: string;
  difficulty?: string;
}
