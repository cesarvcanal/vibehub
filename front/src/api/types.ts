/**
 * TypeScript mirror of the HTTP contract in `docs/API.md`.
 *
 * The back-end is the authority: nothing here invents a field the contract does not describe.
 * Fields the contract marks optional are optional here too, so a slightly older server never
 * crashes the UI.
 */

import type { CommandAgentTool } from "@/features/board/lib/sdkChat";
import type { AgentTimelineData, TimelineItem } from "@/features/board/lib/sdkDetail";

/* ------------------------------------------------------------------ auth */

/**
 * `owner` runs the install (every project, every card, the accounts, the vault, the settings, the
 * people). `member` is somebody the owner invited: they see only what has been shared with them.
 */
export type Role = "owner" | "member";

/** A person's GitHub identity: whose account the card pushes as, and who signs its commits. */
export interface UserGit {
  /** Id of a connection in `GET /api/github`. Absent = the project's account. */
  githubConnectionId?: string;
  /** Commit author. Absent = the install's `settings.git`. */
  gitName?: string;
  gitEmail?: string;
  /** Claude account this person's new cards are born on (owner-set). Absent = the project's / default. */
  claudeAccountSlug?: string;
}

export interface User {
  id: string;
  username: string;
  role: Role;
  createdAt?: string;
  /** Absent = nothing configured, so this person inherits the project's and the install's. */
  git?: UserGit;
  /** Only on `/auth/me`: the signed-in person's own Claude account. Absent = they have none. */
  claudeAccountSlug?: string;
}

/** `GET /api/users` — owner only. */
export interface UsersResponse {
  users: User[];
}

/**
 * What a member may do with a card that was shared with them: `work` types into the session,
 * `view` only reads it. A card reached through its project AND directly takes the stronger of the
 * two.
 */
export type ShareLevel = "work" | "view";

/** A share as the server answers it — the username rides along, because the screen shows people. */
export interface Share {
  kind: "card" | "project";
  targetId: string;
  userId: string;
  username: string;
  level: ShareLevel;
  createdAt: number;
}

/** `GET /api/cards/:id/shares` and `GET /api/projects/:id/shares` — owner only. */
export interface SharesResponse {
  shares: Share[];
}

export type GuestLinkDuration = "1d" | "7d" | "30d" | "never";

export interface GuestLink {
  id: string;
  cardId: string;
  withOwnerMcps: boolean;
  label?: string;
  createdBy: string;
  createdAt: number;
  expiresAt: number | null;
}

export interface GuestLinksResponse {
  links: GuestLink[];
}

export interface CreatedGuestLinkResponse {
  link: GuestLink;
  token: string;
  session: SessionChange;
}

export interface GuestMeResponse {
  guest: {
    cardId: string;
    project: Project;
    label: string | null;
    expiresAt: number | null;
    withOwnerMcps: boolean;
  };
}

/** `GET /api/auth/me` */
export interface MeResponse {
  user: User;
}

/* ----------------------------------------------------------------- setup */

/**
 * The four things a fresh install has to get through. Every one is a boolean the server
 * computes from real state, which is what makes the wizard resumable: reloading the page
 * re-reads this and lands on the same step.
 */
export interface SetupSteps {
  /** An owner account exists. */
  owner: boolean;
  /** A runner container has been provisioned and is reachable. */
  runner: boolean;
  /** Claude is installed and signed in inside the runner. */
  claude: boolean;
  /** A GitHub token is stored. Optional in practice — the wizard lets you skip it. */
  github: boolean;
}

/** `GET /api/setup/state` (public) */
export interface SetupState {
  /** No owner account yet — the install has never been configured. */
  fresh: boolean;
  steps: SetupSteps;
  runner: RunnerStatus;
}

/* ---------------------------------------------------------------- runner */

/** `GET /api/runner` */
export interface RunnerStatus {
  /** The container is up right now. */
  running: boolean;
  /** The container exists (running or stopped). */
  exists: boolean;
  /** `claude` is on PATH inside the container. */
  claudeInstalled: boolean;
  /** The Docker daemon we were told to use answered. */
  dockerReachable: boolean;
  /** Container name. */
  container: string;
  /** Host the Docker daemon lives on — empty/undefined means this machine. */
  host?: string;
  /**
   * `WS /api/runner/terminal` is available — a shell inside the runner container, which is where
   * `claude` and `gh` get signed in by hand. Absent on a server that predates the route.
   */
  terminal?: boolean;
  /** Free-form explanation for whatever is currently wrong. */
  detail?: string;
}

/**
 * Where the runner lives.
 * - `local` — the Docker daemon on the same machine as the vibehub server.
 * - `ssh`   — a Docker daemon on another host, reached over SSH.
 */
export type RunnerKind = "local" | "ssh";

export interface RunnerSettings {
  kind: RunnerKind;
  /** Container name vibehub manages. */
  container: string;
  /** `user@host` target when `kind === "ssh"`. */
  host?: string;
  /** SSH login user when `kind === "ssh"`. */
  user?: string;
  /** Path to the private key on the vibehub server when `kind === "ssh"`. */
  keyPath?: string;
  /** Image the runner container is built from. */
  image?: string;
}

/** A single line of `WS /api/runner/logs`. Plain strings are also accepted. */
export interface RunnerLogEvent {
  line?: string;
  /** Terminal event: provisioning finished. */
  done?: boolean;
  ok?: boolean;
  error?: string;
}

/* -------------------------------------------------------------- settings */

export interface GitIdentity {
  name: string;
  email: string;
}

/** Native chat permission gate: mirror the Terminal tab, or ask for the sensitive set in the chat. */
export type SdkPermissionMode = "same-as-terminal" | "ask-sensitive";

/** `GET /api/settings` */
export interface Settings {
  git: GitIdentity;
  /** Let cards keep running without asking for confirmation on every tool call. */
  autonomous: boolean;
  /** Display name of the built-in default Claude profile. */
  defaultAccountLabel: string | null;
  /** Set once the wizard finished, so it stops taking over the router. */
  setupCompletedAt: string | null;
  transcribeLanguage?: string | null;
  transcribeKeywords: string[];
  /** Minutes a terminal may sit idle before it is hibernated. 0 = never. */
  idleHibernateMinutes?: number;
  /** Native chat as the Chat tab of every card (default on). Off = classic chat everywhere. */
  sdkDriver?: boolean;
  /** Native chat permission gate: mirror the Terminal tab, or ask for the sensitive set in the chat. */
  sdkPermissionMode?: SdkPermissionMode;
  /** Resume automatically a native-chat turn a panel deploy interrupted (default on). */
  sdkAutoResume?: boolean;
  selfProjectId?: string | null;
  runner: RunnerSettings;
  /** Externally reachable base URL, when the install has one. */
  publicUrl?: string;
}

/* ------------------------------------------------------------------ cofre */

export type CredentialType = "userpass" | "token";

/** A named credential in the Cofre. The VALUE never comes back — only this metadata does. */
export interface Credential {
  id: string;
  name: string;
  type: CredentialType;
  createdAt: number;
  usedAt?: string;
}

/** A login captured on a card's browser, pending a save decision. NEVER carries the password. */
export interface CardCapture {
  id: string;
  host: string;
  suggestedName: string;
  username: string;
  at: number;
}

/**
 * `GET /api/cards/:id/browser` — whether the card's Chromium is up in the runner, and whether input
 * landed in it in the last few seconds. This is what makes an agent's browser session visible from
 * the card bar without opening the pane.
 */
export interface CardBrowserStatus {
  live: boolean;
  busy: boolean;
  /** "agent" (the default) or "human" while a person has explicitly taken the wheel. */
  control: "agent" | "human";
  /** Which person holds it — so a second viewer reads a name, not a locked button. */
  controlBy: string | null;
}

/** `PATCH /api/settings` — partial, only the keys you send are touched. */
export interface SettingsPatch {
  git?: Partial<GitIdentity>;
  autonomous?: boolean;
  defaultAccountLabel?: string | null;
  transcribeLanguage?: string | null;
  transcribeKeywords?: string[];
  idleHibernateMinutes?: number;
  sdkDriver?: boolean;
  sdkPermissionMode?: SdkPermissionMode;
  sdkAutoResume?: boolean;
  selfProjectId?: string | null;
  runner?: Partial<RunnerSettings>;
}

export type PlatformFailureSource = "backend_error" | "slow_turn" | "stalled_turn" | "agent_report" | "screen_error";
export type PlatformFailureStatus = "open" | "investigating" | "resolved" | "concluded_without_fix" | "dismissed";
export type PlatformFailureDismisser = "owner" | "investigation";

export const FAILURE_TRIGGERS = ["system", "person", "unknown"] as const;
export type FailureTrigger = (typeof FAILURE_TRIGGERS)[number];

export interface FailureNarrative {
  context: string;
  whatHappened: string;
  cause: string;
  trigger: FailureTrigger;
  triggerReason: string;
}

export const FAILURE_NARRATIVE_UNAVAILABLE_REASONS = ["no_api_key", "request_failed"] as const;
export type FailureNarrativeUnavailableReason = (typeof FAILURE_NARRATIVE_UNAVAILABLE_REASONS)[number];

export const INVESTIGATION_VERDICTS = ["vibehub_bug", "not_a_bug", "inconclusive"] as const;
export type InvestigationVerdict = (typeof INVESTIGATION_VERDICTS)[number];

export interface FailureInvestigationReport {
  verdict: InvestigationVerdict;
  conclusion: string;
  howItHappened: string;
  cause: string;
  resolution: string;
  pendingDecision?: string;
  fixedByPrUrl?: string;
  fixedByPrMergedAt?: number;
  reportedAt: number;
}

export interface PlatformFailure {
  id: string;
  signature: string;
  source: PlatformFailureSource;
  status: PlatformFailureStatus;
  component: string;
  symptom: string;
  evidence: string;
  reproduction?: string;
  hypothesis?: string;
  explanation?: string;
  logAction?: string;
  originCardId?: string;
  occurrences: number;
  affectedCardIds: string[];
  firstSeenAt: number;
  lastSeenAt: number;
  investigationCardId?: string;
  resolvedAt?: number;
  recoveredAt?: number;
  dismissedAt?: number;
  dismissedBy?: PlatformFailureDismisser;
  narrative?: FailureNarrative;
  narrativeUnavailable?: FailureNarrativeUnavailableReason;
  investigationReport?: FailureInvestigationReport;
  previousInvestigationReport?: FailureInvestigationReport;
}

export interface PlatformFailureNotice {
  id: string;
  source: PlatformFailureSource;
  status: PlatformFailureStatus;
  explanation?: string;
  occurrences: number;
  firstSeenAt: number;
  lastSeenAt: number;
  details?: Pick<PlatformFailure, "symptom" | "component" | "evidence" | "reproduction" | "hypothesis" | "narrative" | "narrativeUnavailable" | "investigationReport" | "previousInvestigationReport">;
  hasOpenInvestigationCard?: true;
}

export interface PlatformFailureInvestigation {
  failure: PlatformFailure;
  card: { id: string; projectId: string; title: string };
  isNewInvestigation: boolean;
}

export interface ScreenErrorReport {
  message: string;
  screen: string;
  stack?: string;
  componentStack?: string;
}

/** `GET /api/transcribe` — what voice input can do on THIS install. */
export interface TranscribeStatus {
  /** An OpenAI key is stored; without one the microphone has nothing to talk to. */
  available: boolean;
  /** A Claude key is stored too, so transcriptions get proofread before they come back. */
  proofread: boolean;
  /** ISO 639-1 hint sent to the recogniser, or null for auto-detect. */
  language: string | null;
}

export interface VoiceActionCall {
  callId: string;
  name: string;
  arguments: string;
}

export interface VoiceActionResult {
  output: unknown;
}

export type VoiceDropCause = "peer_failed" | "channel_closed";

export interface VoiceDropReport {
  cause: VoiceDropCause;
  sessionId: string | null;
  liveForMs: number;
  peer: RTCPeerConnectionState | null;
  ice: RTCIceConnectionState | null;
  channel: RTCDataChannelState | null;
  iceDisconnectedForMs: number | null;
  sentBytes: number | null;
  receivedBytes: number | null;
  lastInputAgoMs: number | null;
  lastOutputAgoMs: number | null;
}

export interface VoiceDropNote extends VoiceDropReport {
  online: boolean;
  hidden: boolean;
}

/** `POST /api/cards/:id/transcribe` */
export interface Transcription {
  text: string;
  proofread: boolean;
}

export interface CentralResponse {
  card: Card;
}

export type CentralPendencyState = "open" | "answered" | "cancelled";

export interface CentralPendency {
  id: string;
  centralId: string;
  question: string;
  options?: string[];
  recommendedOption?: string;
  blocks: string;
  state: CentralPendencyState;
  createdAt: number;
  answer?: string;
  instruction?: string;
  answeredAt?: number;
  cancelledAt?: number;
}

export interface CentralPendencyReply {
  answer?: string;
  instruction?: string;
}

export type CentralTaskState = "queued" | "working" | "waiting_owner" | "ready_for_review" | "delivered" | "cancelled";

export interface CentralTask {
  id: string;
  centralId: string;
  title: string;
  state: CentralTaskState;
  note?: string;
  cardId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface CentralPanel {
  pendencies: CentralPendency[];
  tasks: CentralTask[];
}

export interface AwaitingAnswersProject {
  projectId: string;
  projectName: string;
  centralId?: string;
  pendencies: CentralPendency[];
  requests: ProjectDefinitionRequest[];
}

export interface AwaitingAnswers {
  projects: AwaitingAnswersProject[];
}

export interface CentralPendencyAnswerResponse {
  pendency: CentralPendency;
}

export interface CentralSummary {
  openPendencies: number;
}

export type DefinitionRequestKind = "definition" | "validation";
export type DefinitionRequestState = "draft" | "sent" | "answered";

export interface PersonName {
  id: string;
  username: string;
}

export interface DefinitionRequest {
  id: string;
  projectId: string;
  cardId: string;
  kind: DefinitionRequestKind;
  question: string;
  options?: string[];
  recommendedOption?: string;
  blocks: string;
  blocksWorkNow: boolean;
  state: DefinitionRequestState;
  createdAt: number;
  sentAt?: number;
  answer?: string;
  instruction?: string;
  answeredAt?: number;
  deliveredAt?: number;
  cardGoneAt?: number;
  deliveryError?: string;
  deliveryInProgress?: true;
  requestedBy?: PersonName;
  answeredBy?: PersonName;
  cardTitle?: string;
}

export interface CardDefinitionRequests {
  canAnswer: boolean;
  requests: DefinitionRequest[];
}

export interface ProjectDefinitionRequest extends Omit<DefinitionRequest, "cardId" | "deliveryError"> {
  cardId?: string;
  cardReachable: boolean;
  deliveryFailed?: true;
  fromCentral?: true;
}

export interface ProjectDefinitionRequests {
  canAnswer: boolean;
  requests: ProjectDefinitionRequest[];
}

export interface SentDefinitionRequests {
  requests: ProjectDefinitionRequest[];
}

export interface DefinitionRequestResponse {
  request: DefinitionRequest;
}

export interface ProjectDecider {
  decider: PersonName | null;
  candidates: PersonName[];
}

/**
 * `GET /api/features` — install-wide flags every signed-in user can read (settings stay
 * owner-only). `sdkChat` true = the Chat tab of EVERY card is the native (SDK) chat; false = the
 * classic transcript chat. It replaced the per-card `sdkChat` opt-in (2026-08-31).
 */
export interface InstallFeatures {
  sdkChat: boolean;
  /**
   * How long a card sits untouched in `done` before the server purges it (days; 0 = never).
   * Absent on a server older than the countdown — the card then shows none.
   */
  doneRetentionDays?: number;
}

/* ---------------------------------------------------------------- github */

/**
 * A GitHub ACCOUNT vibehub can clone as. There is no OAuth: a connection is a token somebody pasted
 * (a fine-grained PAT with Contents read/write, or a classic token with `repo`). The token itself
 * never comes back from the server — only this identity does.
 */
export interface GithubConnection {
  id: string;
  /** What the human called it ("personal", "acme org"). */
  label: string;
  /** GitHub login the token resolves to. */
  login: string;
  /** OAuth scopes, when GitHub reports them (classic tokens only). */
  scopes?: string[];
  createdAt: number;
  /** The stored token still works — a live check the server did while answering. */
  ok?: boolean;
  /** Why it does not (revoked, expired). */
  error?: string;
}

/** `GET /api/github` — every account, in connection order. The first one is the default. */
export interface GithubState {
  connections: GithubConnection[];
}

export interface GithubRepo {
  fullName: string;
  cloneUrl: string;
  private: boolean;
  defaultBranch: string;
  updatedAt: string;
}

/** `GET /api/github/repos/:owner/:repo/branches` — every branch, the default one first. */
export interface GithubBranches {
  branches: string[];
  defaultBranch: string | null;
  /** The repo has more branches than the back reads; the list came truncated. */
  truncada: boolean;
}

/* ------------------------------------------------------- projects & cards */

/**
 * Board columns. `waiting` and `working` mirror what the Claude hooks report from inside the
 * runner; `backlog`, `paused` and `done` are only ever set by a human.
 */
export type CardColumn = "backlog" | "waiting" | "working" | "paused" | "done";

/** What the Claude hook callback (`POST /api/runner/status`) reports. */
export type CardStatus = "working" | "waiting";

export type MessageAuthor = "user" | "agent";

export interface Project {
  id: string;
  name: string;
  /** `owner/repo`, when the project is backed by a GitHub repository. */
  repoFullName?: string;
  cloneUrl?: string;
  /** Branch new card worktrees start from. */
  baseBranch: string;
  /** Claude account cards inherit. Absent = the runner's default profile. */
  defaultAccountSlug?: string;
  /** GitHub account this repository is cloned with. Absent = the first connection. */
  githubConnectionId?: string;
  /** Position in the sidebar, smallest first. */
  position: number;
  createdAt: number;
  updatedAt?: number;
}

export interface NewProject {
  name: string;
  repoFullName?: string;
  cloneUrl?: string;
  baseBranch?: string;
  defaultAccountSlug?: string;
  /** GitHub account the repository belongs to. Absent = the first connection. */
  githubConnectionId?: string | null;
}

/** `PATCH /api/projects/:id` — the edit form's fields, in the wire names; null CLEARS a field. */
export interface ProjectPatch {
  name: string;
  repoFullName: string | null;
  cloneUrl: string | null;
  baseBranch?: string;
  defaultAccountSlug: string | null;
  githubConnectionId: string | null;
}

export interface Card {
  id: string;
  projectId: string;
  title: string;
  column: CardColumn;
  /** Position inside the column, smallest first. */
  position?: number;
  /** Branch the card's worktree is on. */
  branch?: string;
  /** Branch the worktree was cut from. */
  base?: string;
  /**
   * LOCKED to its base: this card delivers only as a pull request against `base`, and never merges.
   * Set by the owner when the card is created (or from the card's options later). Absent = free.
   */
  locked?: boolean;
  central?: true;
  ownerUserId?: string | null;
  /** tmux session name inside the runner. Derived by the server — never user input. */
  tmuxSession: string;
  /** Worktree directory slug inside the runner. Derived by the server. */
  worktreeSlug: string;
  /** Live hook status. Absent/null = no running Claude process. */
  status?: CardStatus | null;
  statusAt?: number;
  lastMessageAt?: number;
  lastMessageFrom?: MessageAuthor;
  accountSlug?: string;
  accountLoan?: AccountLoan;
  /** Family alias the card pins (`opus`); the CLI resolves it to the newest release. */
  model?: string;
  /** Reasoning level the card pins (`low`…`max`). Absent = the account's own. */
  effort?: string;
  /** Claude session id this card resumes. */
  resumeSessionId?: string;
  /** Native chat (beta): this card's conversation runs over the Agent SDK driver socket. */
  sdkChat?: boolean;
  /** First time the card's terminal was opened — presence means "attach instantly". */
  openedAt?: number;
  /**
   * Workspace pre-provisioned in the background at creation (clone/worktree/session already exist)
   * without the card ever being opened. Also allows an instant attach.
   */
  preparedAt?: number;
  pausedAt?: number | null;
  /**
   * HIBERNATED: the session was killed for having sat idle, and nothing else changed — the card is
   * in the same column, in the same place, with no dot. It is the "gone cold" mark, not a move.
   * Opening the card clears it (the session comes back with `claude -c`, same conversation).
   */
  hibernatedAt?: number | null;
  idleCleanup?: "running" | "cleaned" | "dependencies_removed";
  /**
   * The shared brain, the MCP set, or this card's own model/account (`config`) changed while it was
   * mid-turn. Claude only reads any of them at start-up, so the server defers the restart instead of
   * interrupting work: the card picks the new configuration up the moment it goes idle. Absent/null
   * = nothing pending.
   */
  restartPendingAt?: number | null;
  /** Which write scheduled the deferred restart. */
  restartReason?: "brain" | "mcp" | "plugin" | "config" | "deploy";
  /**
   * What the agent inside the card SAID about its own work (via `vibehub_report`): 'working' (still
   * on it), 'ready' (done, ready to deliver/review), 'needs_me' (wants a decision from the user) or
   * 'blocked' (cannot proceed). Orthogonal to `status`/`column` — it never moves the card. Absent =
   * the agent has said nothing.
   */
  declaredState?: DeclaredState;
  /** One-line summary the agent reported with `declaredState`. */
  declaredSummary?: string;
  /**
   * Since when the card's running turn is BLOCKED on a person (epoch ms): a question or permission
   * card of the native chat is open. Set and cleared by the server as the cards open and close;
   * null/absent = nothing pending. Only meaningful while `status` is `working`.
   */
  awaitingDecisionAt?: number | null;
  /**
   * Since when the card's conversation is STOPPED on a question to the person (epoch ms): the turn
   * ended on one and nobody answered — the prose question of the chat's "Decisões pendentes" tray.
   * Set by the server at the end of each turn, cleared when the next one starts.
   */
  pendingQuestionAt?: number | null;
  voiceCallAt?: number | null;
  /** Last time a human typed into this card's terminal (epoch ms). */
  humanActiveAt?: number;
  humanActiveUserId?: string;
  /**
   * Last sign of life the server itself produced for the card (epoch ms): an open/wake, an
   * instruction delivered to it. Read only by the done-card countdown, which must count it as the
   * server's retention does.
   */
  activityAt?: number;
  /**
   * When the card was moved to `done` (epoch ms); cleared when it leaves. One of the stamps the
   * done-card retention counts from — see `features/board/lib/doneRetention`.
   */
  doneAt?: number;
  /**
   * Previews the agent registered (via `vibehub_preview`): ports to open through `/preview/<port>/`.
   * The chip on the card bar and the first section of the Preview menu render from this. Absent =
   * the agent registered none. The server prunes entries whose port stopped listening.
   */
  previews?: CardPreview[];
  /**
   * Who is working the card right now (the person its commits and pushes go out as). The PR-review
   * dialog suggests them as the author, the one who fixes what the reviewer finds. Absent = nobody
   * recorded yet.
   */
  actorUserId?: string;
  /**
   * The pull requests the card delivered, one per base branch (`dev`, `prod`…). The chat shows one
   * block for each, with the "Pedir revisão" button. Absent = the card never opened a PR.
   */
  prs?: CardPr[];
  waitingFor?: CardWait;
  waitTargetTitle?: string;
  /**
   * ANALYSIS CARD: the branch of the PR it analyses and fixes (the panel's "Analisar"). Its PR line offers
   * no "Pedir revisão": the card itself is that PR's analysis. Absent = a regular card.
   */
  pushBranch?: string;
  /**
   * Summary of the card's most recent review that was not cancelled — enough for the block and the
   * sidebar line; the full thing is `GET /api/cards/:id/review`. Absent = never reviewed.
   */
  review?: ReviewSummary;
  /**
   * The most recent review of EACH PR the card follows (its own and the ones it attached), only when
   * more than one PR was reviewed: one line per PR reads its own. Absent = `review` says it all.
   */
  reviews?: ReviewSummary[];
  analysisMerging?: true;
  hasDefinitionDraft?: true;
  mergeOrder?: MergeOrder;
  createdAt: number;
  updatedAt?: number;
}

/** The 403 of `GET /projects/:id/prs`: the asker's GitHub account (`login`) does not see the project's `repo`. */
export interface RepoAccessRefusal {
  error: string;
  login: string;
  repo: string;
}

export interface PrSettingUpRefusal {
  error: string;
  username: string;
}

/** An open pull request of a project's repository, as GitHub has it right now (`GET /projects/:id/prs`). */
export interface ProjectPull {
  number: number;
  title: string;
  url: string;
  /** GitHub login of who opened it. */
  author: string;
  /** The PR's head branch. */
  branch: string;
  /** The branch it targets. */
  base: string;
  /** The head lives in another repository: it cannot be analysed (the fixes would have nowhere to go). */
  fromFork: boolean;
  draft: boolean;
  /** ISO timestamp of the last update on GitHub. */
  updatedAt: string;
  /** The card analysing it right now, when there is one. */
  analysisCardId?: string;
  analysisByAnotherPerson?: true;
  /** Its branch has a name vibehub refuses for a card (accents, `+`, over 80 chars): it cannot be analysed. */
  unsupportedBranch?: true;
}

/** Who can review or co-author an analysis of a project (`GET /projects/:id/analysis-people`). */
export interface AnalysisPerson {
  id: string;
  username: string;
  /** The GitHub login their commits would go out as: the PR's author never reviews their own PR. */
  githubLogin?: string;
}

/** The people of an analysis: who works the card, and who is credited on its commits. */
export interface AnalysisRoles {
  reviewerUserId: string;
  coauthorUserId?: string;
}

/** What `POST /projects/:id/prs/:number/analysis` answers: the analysis card, new or the active one. */
export interface PrAnalysisStart {
  card: Card;
  created: boolean;
}

export interface PrClaim {
  prNumber: number;
  userId: string;
  username: string;
}

export type PrLiveEvent =
  | { type: "claims"; claims: PrClaim[] }
  | { type: "pulls-changed" }
  | { type: "claim-refused"; prNumber: number; username: string }
  | { type: "error"; code: "read_only" };

export type CardWaitOutcome = "pr_merged" | "concluded" | "deleted";

export interface CardWait {
  cardId: string;
  instruction: string;
  createdAt: number;
  createdBy: string;
  base?: string;
  readyAt?: number;
  outcome?: CardWaitOutcome;
  prNumber?: number;
  failure?: { at: number; reason: string };
}

/** A pull request the card delivered — see `Card.prs`. */
export interface CardPr {
  number: number;
  url: string;
  /** The branch the PR targets. */
  base: string;
  /** The PR's head: the card's own branch at the time of the delivery. */
  branch: string;
  /** When this base first got a PR from the card (epoch ms). */
  openedAt: number;
  /**
   * When the server saw the PR MERGED (epoch ms): `deliver` writes it on a successful merge. Absent =
   * open, or closed without a merge (not tracked). A merged PR leaves the chat and cannot be reviewed.
   */
  mergedAt?: number;
  /**
   * Somebody else's open PR ATTACHED to this card to be reviewed from here (`vibehub_attach_prs`): its
   * fixes run in the card that works its branch, or in a correction card on the author's Claude
   * account. Absent = delivered by the card.
   */
  attached?: true;
  /** GitHub login of who opened it (attached PRs): the dialog suggests that person as the author. */
  author?: string;
  /** Its title on GitHub (attached PRs). */
  title?: string;
}

export type BranchPrState = "open" | "draft" | "merged" | "closed";

export type BranchPrChecksState = "passed" | "failed" | "pending";

export interface BranchPrChecks {
  state: BranchPrChecksState;
  passed: number;
  total: number;
}

export interface BranchPr {
  number: number;
  title: string;
  url: string;
  state: BranchPrState;
  head: string;
  base: string;
  checks?: BranchPrChecks;
}

export type BranchPrKind = "workBranch" | "sourceBranch";

export type CardBranchPr =
  | { kind: null }
  | { kind: BranchPrKind; pr: BranchPr | null };

/** One preview the agent announced on a card — see `Card.previews`. */
export interface CardPreview {
  port: number;
  /** What the agent called it ("front", "storybook"). Absent = the port speaks for itself. */
  label?: string;
  /**
   * Start command the agent announced — the relaunch recipe. Present = a stopped preview can be
   * restarted from the UI (`POST /cards/:id/previews/:port/restart`); absent = only the card's
   * agent can bring it back.
   */
  command?: string;
  /** Where the command runs inside the runner. */
  cwd?: string;
  createdAt: number;
}

/** `POST /api/cards/:id/previews/:port/restart` — the relaunched preview, once its port listens. */
export interface RestartedPreview {
  restarted: true;
  port: number;
  /** Same-origin path to open (`/preview/<port>/`). */
  path: string;
}

/** The agent's own read of where its work stands — see `Card.declaredState`. */
export type DeclaredState = "working" | "ready" | "needs_me" | "blocked";

export interface NewCard {
  projectId: string;
  title: string;
  /** Optional fields go through the same validation an edit uses. */
  branch?: string;
  /** Branch the worktree is cut FROM. Absent = the project's base branch. */
  base?: string;
  /** Lock the card to that base: delivery is a PR against it, never a merge. */
  locked?: boolean;
  accountSlug?: string | null;
  model?: string;
  resumeSessionId?: string;
}

/** `PATCH /api/cards/:id` — moving to `done` is always a manual, human action. */
export interface CardPatch {
  title?: string;
  column?: CardColumn;
  position?: number;
  /** null clears it (inherit the project's account again). */
  accountSlug?: string | null;
  /** null clears it (back to the account default). */
  model?: string | null;
  /** Reasoning level; null clears it (back to the account's own). */
  effort?: string | null;
  /** Native chat (beta) opt-in for this card; false/null go back to the transcript chat. */
  sdkChat?: boolean | null;
  /** null clears it (back to the derived `card/<worktreeSlug>`). */
  branch?: string | null;
  base?: string;
  /** Locks the card to its base (deliver = a PR against it, never a merge); false/null unlocks. Owner-only, like the branch and its base. */
  locked?: boolean | null;
  /** Imported session; null clears it (back to `claude -c`). */
  resumeSessionId?: string | null;
}

/**
 * `GET /api/cards/:id/session` — what the card is ACTUALLY running right now.
 *
 * The card record only says what was PINNED (`model`, `accountSlug`), and most cards pin nothing:
 * they inherit. So the pills used to read "Default model" and "Main (default)", which is the one
 * thing nobody wants from them — the question is always "which model is answering me", never
 * "did somebody type a model into this card".
 *
 * `model` is read from the live session transcript (the last assistant turn), so it is the truth
 * and not a guess; `account` is the effective account after card -> project -> default, already
 * resolved to a display name. A card whose agent has not answered yet has no turn to read, and the
 * route says so with nulls rather than inventing one.
 */
export interface CardSessionInfo {
  /** Model id from the last assistant turn, or null while the session has not answered yet. */
  model: string | null;
  /** Display name for that model when the server knows one. */
  modelLabel: string | null;
  /**
   * Reasoning level the session runs on, as the server read it (Claude Code stamps it on every
   * assistant turn), or null while nothing says — a server that predates the field included.
   */
  effort: string | null;
  /** The account the session is really using. */
  account: { slug: string | null; name: string };
  /**
   * What the terminal is doing right now. The chat needs it: with no card list beside it (a phone
   * has none) this poll is the only thing that says "the agent is still working".
   */
  situation: CardSituation;
}

/**
 * What a model/account switch did to the LIVE session, straight from the server: `restarted` = the
 * session was ended and the reattach starts Claude with the new one, in the same conversation;
 * `pending` = Claude was working, so it applies the moment the card goes idle; `live` = the native
 * chat took the new intelligence in place — nothing restarted, the turn in flight goes on already on
 * it; `none` = there was no live session to change (the pin is simply what the next start uses).
 */
export type SessionChange = "none" | "restarted" | "pending" | "live";

/**
 * A terminal's current situation, as the server words it. `stopped` = the session is still there but
 * Claude has EXITED, leaving a bare shell (a `/exit`, a crash) — the chat surfaces it as
 * "Claude parou" with a Restart, instead of a silent shell that quietly swallows what you type.
 */
export type CardSituation = "working" | "waiting" | "paused" | "done" | "stopped" | "no session";

export interface RestartAllResult {
  restarted: number;
  skipped: number;
}

export interface UploadResult {
  /** Path of the uploaded file *inside the runner*. */
  path: string;
}

/** An attached document turned into text by the runner (`GET /cards/:id/uploads/:file/preview`). */
export interface AttachmentPreview {
  formato: string;
  /** Markdown: a spreadsheet becomes one table per sheet, Word becomes paragraphs and tables. */
  texto: string;
  truncado: boolean;
}

/* --------------------------------------------------------------- PR review */

/** `cancelled` exists on the server but never reaches a card summary. */
export type ReviewPhase = "reviewing" | "fixing" | "ready" | "impasse" | "merged" | "cancelled";
/**
 * Who acts on it: `blocking` (a bug) and `improvement` (a change inside the PR that keeps behavior) the
 * author's AI handles on its own; `question` waits for a person's decision; `suggestion` for a person's choice.
 */
export type FindingSeverity = "blocking" | "improvement" | "suggestion" | "question" | "refuted";
/** What a person decided about a finding. */
export type FindingDecision = "keep" | "accept_risk" | "block" | "drop";
export interface DecideFindingRequest {
  findingId: string;
  decision: FindingDecision;
  answer?: string;
}
/** `wontfix`: the author will not apply a suggestion or improvement, and said why (those two only). */
export type FindingStatus = "open" | "fixed" | "contested" | "accepted_risk" | "dropped" | "wontfix";

export interface MergeOrder {
  sha: string;
  target: string;
  prUrl: string;
  orderedBy: string;
  connectionId: string;
  orderedAt: number;
  repinnedAt?: number;
  stalledNoticeAt?: number;
  ending?: { outcome: string; cause: string; nextStep?: string };
  claimedAt?: number;
}

/** What a board card carries about its review: the line of the block and of the sidebar. */
export interface ReviewSummary {
  id: string;
  prNumber: number;
  phase: ReviewPhase;
  /** 1-based; the server stops at 3. */
  round: number;
  side?: "author" | "hub";
  /**
   * Doubts no human decided yet — only on a card's summary, and only when there is one. With the
   * review in `reviewing`, the line reads "aguardando decisão" instead of the AIs' round.
   */
  pendingQuestions?: number;
  /** A `ready` review whose author's AI is in a turn right now (hooks or native chat): "IA trabalhando". */
  authorWorking?: boolean;
  /**
   * A `ready` review whose merge gate on the approved commit is still running, failed while the author's
   * AI fixes it (`fixing`: it reruns on its own), or failed and waits for a person; or the PR conflicts with its
   * base while the author's AI brings it in (`conflict`) or past the orders it gets (`conflictFailed`): not
   * "ready to merge".
   */
  mergeGateState?: "running" | "fixing" | "failed" | "conflict" | "conflictFailed" | "noVerifyScript";
}

export interface FindingProof {
  kind: "failing_test" | "rule" | "scenario";
  ref: string;
  detail?: string;
}

export type FindingScope = "pr" | "outside";
export type FindingRecommendation = "fix" | "leave";

export interface Finding {
  id: string;
  severity: FindingSeverity;
  title: string;
  /** The problem in plain words: what is wrong and what happens if it stays. Absent on old findings. */
  problem?: string;
  file?: string;
  line?: number;
  proof?: FindingProof;
  fix?: string;
  scope?: FindingScope;
  recommendation?: { choice: FindingRecommendation; reason: string };
  status: FindingStatus;
  introducedInRound: number;
  introducedAtSha?: string;
  commit?: string;
  authorReply?: string;
  reviewerReply?: string;
  humanDecision?: FindingDecision;
  answerOptions?: string[];
  humanAnswer?: string;
  /** A suggestion someone already sent the author to apply; while it stays open it is not offered again. */
  requested?: { by: string; at: number };
}

export const ANALYSIS_DIMENSIONS = ["codeReview", "simplify"] as const;
export const LEGACY_ANALYSIS_DIMENSIONS = ["correctness", "security", "performance", "contracts", "tests", "repoRules"] as const;
export type AnalysisDimension = (typeof ANALYSIS_DIMENSIONS)[number] | (typeof LEGACY_ANALYSIS_DIMENSIONS)[number];
export type AnalysisStage = "analysed" | "done" | "fleet_unavailable";
export type AnalysisSeverity = Exclude<FindingSeverity, "refuted">;
export type DimensionHealth = "ok" | "attention" | "problem" | "not_run" | "skipped";
export type AnalysisVerdict = "apt" | "not_apt" | "pending";

export type AnalysisFinding = Pick<Finding, "id" | "title" | "problem" | "file" | "line" | "proof" | "fix" | "scope" | "recommendation"> & {
  severity: AnalysisSeverity;
  dimension: AnalysisDimension;
  fromRound?: number;
} & (
  | { status: "open" }
  | { status: "fixed"; commit: string }
  | { status: "fixed"; prDescriptionChange: string }
  | { status: "decided"; decision: string }
);

export interface DimensionRun {
  key: AnalysisDimension;
  status: "ran" | "skipped" | "not_run";
  reason?: string;
  unverifiedCount?: number;
}

export interface AnalysisReport {
  cardId: string;
  prUrl: string;
  prNumber: number;
  analysedSha: string;
  stage: AnalysisStage;
  summary: string;
  dimensions: DimensionRun[];
  findings: AnalysisFinding[];
  refutedCount?: number;
  unavailableReason?: string;
  updatedAt: number;
  round?: number;
  sinceSha?: string;
  deliveredSha?: string;
  nextRound?: AnalysisRoundRequest;
}

export type AnalysisPreviousRound = AnalysisReport & { verdict: AnalysisVerdict };

export interface AnalysisRoundRequest {
  round: number;
  sinceSha?: string;
  requestedBy: string;
  at: number;
}

export interface AnalysisReadModel {
  analysis: AnalysisReport;
  previousRounds: AnalysisPreviousRound[];
  canRequestRound: boolean;
  health: Partial<Record<AnalysisDimension, DimensionHealth>>;
  verdict: AnalysisVerdict;
  uncheckedDimensions: AnalysisDimension[];
  canMerge: boolean;
  merging: boolean;
  mergedAt?: number;
  lastMergeRefusal?: AnalysisMergeRefusal;
  mergeGate?: AnalysisMergeGate;
  timeline: AnalysisTimelineEntry[];
  steps: WorkStepView[];
}

export const DELIVER_REASONS = [
  "merged", "gate", "locked", "unauthorized", "push_failed", "pr_failed", "merge_failed", "conflict", "head_moved",
  "review_active", "pushed", "undocumented", "comments_failed", "no_verify_script", "merge_queued", "base_divergente",
] as const;
export type DeliverReason = (typeof DELIVER_REASONS)[number];

export type AnalysisTimelineEvent =
  | { kind: "fixing"; findingId: string }
  | { kind: "fixed"; findingId: string; commit: string }
  | { kind: "recheck"; outcome: "clean" | "found"; note?: string }
  | { kind: "delivered"; reason: DeliverReason; stopped: boolean; prUrl?: string; output?: string }
  | { kind: "report"; stage: AnalysisStage; fixed: number; decided: number; open: number };

export type AnalysisTimelineEntry = AnalysisTimelineEvent & { cardId: string; analysedSha: string; at: number };

export interface AnalysisMergeGate {
  cardId: string;
  analysedSha: string;
  sha?: string;
  state: "running" | "passed" | "failed";
  output?: string;
  at: number;
  noVerifyScript?: true;
}

export interface AnalysisMergeRefusal {
  cardId: string;
  analysedSha: string;
  reason: string;
  output?: string;
  by: string;
  at: number;
}

export type CardAnalysisResponse = AnalysisReadModel | { analysis: null; steps?: WorkStepView[] };

export interface AnalysisRoundAsked {
  round: number;
  delivered: boolean;
}

export interface AnalysisConversationAgent {
  id: string;
  label: string;
  phase: string;
  status: "running" | "done";
  modelLabel?: string;
}

export interface AnalysisConversationItem {
  agentId: string;
  at: number;
  kind: "tool" | "text" | "thinking" | "result";
  tool?: string;
  target?: string;
  text?: string;
}

export interface AnalysisConversation {
  runId: string;
  finished: boolean;
  agents: AnalysisConversationAgent[];
  items: AnalysisConversationItem[];
}

export interface ReviewAgentFeedResponse {
  items: Omit<AnalysisConversationItem, "agentId">[];
}

export interface AnalysisConversationResponse {
  conversation: AnalysisConversation | null;
}

/** A finding a line of the conversation is about, with what that side said of it AT THAT moment. */
export interface ReviewEventItem {
  id: string;
  status: FindingStatus;
  reply?: string;
  commit?: string;
  /** The finding was born in this line (the reviewer's round that opened it). */
  isNew?: boolean;
}

export type IgnoredAnswerReason = "unknown" | "outside_fixing_round" | "stale_round" | "repeated_answer" | "not_awaiting_author";

export interface IgnoredAnswer {
  id: string;
  reason: IgnoredAnswerReason;
}

export interface ReviewEvent {
  at: number;
  round: number;
  who: "reviewer" | "author" | "system" | "human";
  text: string;
  /** The findings this line is about. Absent on system lines and on lines written before the field. */
  items?: ReviewEventItem[];
  ignored?: IgnoredAnswer[];
  headSha?: string;
  /** Who did it, on a human line (the username). */
  by?: string;
}

/** `GET /api/cards/:id/review` — the whole review, as the panel reads it. */
export interface Review extends ReviewSummary {
  /** The AUTHOR's card: where the fixes run and the PR lives. */
  cardId: string;
  /** The card that attached the PR and asked for the review, when it is not the author's. */
  hubCardId?: string;
  projectId: string;
  prUrl: string;
  prBranch: string;
  base: string;
  reviewerUserId: string;
  authorUserId: string;
  coauthorUserId?: string;
  mergerUserId: string;
  reviewerCardId: string;
  findings: Finding[];
  log: ReviewEvent[];
  reviewedSha?: string;
  /** The PR's head the last time anybody saw it; not `reviewedSha` = the PR moved after the review. */
  prHeadSha?: string;
  impasseReason?: string;
  approvePending?: boolean;
  usageLimitWait?: { side: "reviewer" | "author"; until: number };
  /** The merge gate, run on the approved commit as soon as the review is ready (only valid for its `sha`). */
  mergeGate?: MergeGate;
  /** The round the reviewer's AI last handed back: below `round`, the reviewer's turn is still open. */
  lastSubmitRound?: number;
  fleet?: ReviewRoundFleet[];
  createdAt: number;
  updatedAt: number;
}

export interface MergeGate {
  sha: string;
  state: "running" | "passed" | "failed";
  /** The failing gate's output (redacted, capped). */
  output?: string;
  at: number;
  /** This failure was already picked up to rerun on its own; on a failure without `failures`, the old one-rerun rule. */
  autoRetried?: true;
  /** Consecutive failures on this commit since the last human "Try again"; absent on an older failure = 1. */
  failures?: number;
  conflict?: true;
  /** Past the automatic reruns: nothing runs it again without a person. */
  exhausted?: true;
  noVerifyScript?: true;
  owner?: string;
}

export interface ReviewFleetAgent {
  id: string;
  label: string;
  phase: string;
  model?: string;
  modelLabel?: string;
  status: "running" | "done" | "stopped";
  result?: string;
  error?: string;
  endedAt?: number;
}

export type WorkStepKind = "codeReview" | "fixes" | "simplify" | "recheck" | "delivery";
export type WorkStepSide = "reviewer" | "author";

export interface WorkStepView {
  id: string;
  flow: { kind: "review"; side: WorkStepSide } | { kind: "analysis" };
  round: number;
  kind: WorkStepKind;
  startedAt: number;
  endedAt?: number;
  actions?: number;
  summary?: string;
  status: "running" | "done" | "failed" | "interrupted";
  currentTool?: CommandAgentTool;
}

export type WorkStepTimelineResponse = { timeline: AgentTimelineData } | { items: TimelineItem[] };

export interface ReviewFleetRun {
  runId: string;
  name: string;
  phases: string[];
  total: number;
  done: number;
  agents: ReviewFleetAgent[];
  at: number;
  finished: boolean;
  outcome?: "completed" | "killed" | "failed";
}

export interface ReviewRoundFleet {
  round: number;
  runs: ReviewFleetRun[];
}

/** Whether each side's AI is in a turn RIGHT NOW (the card's status), as `GET /cards/:id/review` reads it. */
export interface ReviewWorking {
  author: boolean;
  reviewer: boolean;
}

interface OpenReviewResponse {
  review: Review;
  working?: ReviewWorking;
  /**
   * Whether a merge of the review is running on the server right now. False after a deploy killed one
   * mid-way (the lock lives in memory). Absent from a server that predates it: read as unknown.
   */
  merging?: boolean;
  fleet?: ReviewFleetRun[];
  steps: WorkStepView[];
  /**
   * Client-side only: which read from the server this answer is (`useLiveReview` numbers them as they
   * start). An action's answer put in the cache keeps the number of the read it replaced.
   */
  readSeq?: number;
}

export type ReviewResponse = OpenReviewResponse | { review: null; readSeq?: number };

/** Somebody who can take a role in a review. `canReview` = has a Claude account of their own. */
export interface Person {
  id: string;
  username: string;
  canReview: boolean;
  /** Login of their OWN GitHub connection, when they have one: how an attached PR's author is found. */
  githubLogin?: string;
}

/** `GET /api/cards/:id/people` — members can call it, unlike `GET /api/users`. */
export interface PeopleResponse {
  people: Person[];
}

/** `POST /api/cards/:id/review`. Leave `coauthorUserId` OUT when nobody is chosen: "" is refused. */
export interface StartReviewBody {
  prNumber: number;
  reviewerUserId: string;
  authorUserId: string;
  coauthorUserId?: string;
  mergerUserId: string;
}

/* --------------------------------------------------------------- outbox */

/** What the agent's pane is running — see the server's services/board/outbox.ts. */
export type AgentState = "running" | "shell" | "none";

/** A composed message the server accepted but could not deliver yet. */
export interface OutboxMessage {
  id: string;
  text: string;
  createdAt: number;
  /** Failed delivery attempts. > 0 = it is not merely waiting, it is struggling. */
  attempts: number;
  lastError?: string;
}

/** `GET /api/cards/:id/messages` and the answer to a `POST`. */
export interface OutboxStatus {
  pending: OutboxMessage[];
  agent: AgentState;
}

export interface QueueMessageResult extends OutboxStatus {
  /** true = it went straight into the agent's prompt; false = it is waiting in `pending`. */
  delivered: boolean;
}

/* ------------------------------------------------- accounts, mcps, brain */

/**
 * A Claude account is an isolated profile directory inside the runner, so several logins can
 * coexist and cards can be pinned to one.
 */
export interface Account {
  slug: string;
  /** Display name. The slug is derived from it and is what the profile directory is called. */
  name: string;
  /** A long-lived token is in the vault. The value itself never comes back. */
  hasToken?: boolean;
  createdAt?: number;
  backupAccountSlug?: string;
}

/** `GET /api/accounts` */
export interface AccountsResponse {
  accounts: Account[];
  /** Display name of the built-in default profile. */
  defaultLabel: string;
  defaultBackup: string | null;
}

export interface AccountBackupResponse {
  accountSlug: string;
  backupAccountSlug: string | null;
}

export interface AccountLoginConfirmResponse {
  loggedIn: boolean;
}

export interface AccountLoan {
  originalCardAccountSlug?: string;
  originalEffectiveAccount: string;
  renewsAt?: number;
  exhausted: { accountSlug: string; renewsAt?: number }[];
}

/** One metered plan window: how much is gone, and when it empties again. */
export interface UsageWindow {
  /** 0..100 percent of the window consumed. */
  utilization: number;
  /** ISO instant it resets, or null when the server did not say. */
  resetsAt: string | null;
}

/** Why an account has no numbers. Each one gets its OWN sentence — that is the point of the split. */
export type UsageError = "no_credentials" | "rate_limited" | "unauthorized" | "unreachable";

/**
 * Plan usage of one account. `available` is the only branch the UI needs: with it, three bars;
 * without it, the sentence for `error`.
 */
export interface AccountUsage {
  available: boolean;
  fiveHour?: UsageWindow;
  sevenDay?: UsageWindow;
  sevenDayOpus?: UsageWindow;
  /** When the numbers were READ (not when they were served) — what makes `stale` legible. */
  fetchedAt: number;
  /** true = the last good reading, served while the server is backed off the usage endpoint. */
  stale?: boolean;
  /** Epoch ms the back-off lifts. */
  retryAt?: number;
  error?: UsageError;
}

/** `GET /cards/:id/usage`: the reading of the account this card runs on (`default` = built-in). */
export interface CardUsageResponse {
  slug: string;
  usage: AccountUsage;
}

export interface AccountsUsageResponse {
  /** Keyed by account slug, with `default` for the runner's built-in profile. */
  bySlug: Record<string, AccountUsage>;
  fetchedAt: number;
}

export type McpTransport = "stdio" | "http" | "sse";

/** An MCP server injected into every Claude profile in the runner. */
export interface Mcp {
  id: string;
  name: string;
  kind: McpTransport;
  command?: string;
  args?: string[];
  url?: string;
  /** Names of the environment variables this MCP takes (stdio). Values live in the vault. */
  envKeys?: string[];
  /** Names of the headers this MCP takes (http/sse). Values live in the vault. */
  headerKeys?: string[];
  createdAt?: number;
}

export interface NewMcp {
  name: string;
  kind: McpTransport;
  /** stdio: the executable and its arguments. */
  command?: string;
  args?: string[];
  /** http/sse: the endpoint. */
  url?: string;
  /** Names only — values are stored one at a time through `POST /api/mcps/:id/secret`. */
  envKeys?: string[];
  headerKeys?: string[];
}

/** `GET /api/brain` — the shared CLAUDE.md planted into every card worktree. */
export interface Brain {
  text: string;
  /** What the server ships when nobody has customised it. */
  defaultText: string;
  /** Absent while nothing has been saved. */
  updatedAt?: string;
  /**
   * WHO saved it, when the server records that. A shared instruction file that every terminal in
   * the install obeys is not the kind of thing that should have changed anonymously.
   */
  by?: string;
}

/**
 * What a write to the brain or to the MCP set reports back.
 *
 * Saving does not only persist: the server pushes the new text into every runner profile and
 * restarts the terminals it can. A card that is mid-turn is NOT interrupted — it is flagged
 * instead, and picks the change up when it finishes. So the three numbers are the whole story:
 * whether the push happened at all, how many restarted now, how many will restart later.
 */
export interface ApplyOutcome {
  /** The push into the runner profiles succeeded. False = saved but not live anywhere yet. */
  applied?: boolean;
  /** Idle terminals restarted immediately. */
  restarted?: number;
  /** Busy terminals flagged to restart when their current turn ends. */
  pending?: number;
}

/** `POST /api/brain` / `DELETE /api/brain` — the saved view plus what the push achieved. */
export type BrainWriteResult = Brain & ApplyOutcome;

/** `POST /api/brain/apply` — the manual re-push. */
export interface BrainApplyResult extends ApplyOutcome {
  /** Runner profiles the text was written into. */
  runners?: number;
}

/**
 * `GET /api/brain/projects/:id` — a PROJECT's own brain, delivered as CLAUDE.local.md at the root
 * of each of that project's card worktrees. No seed: empty text = the project has none yet.
 */
export interface ProjectBrain {
  text: string;
  updatedAt?: string;
  by?: string;
}

/** `POST /api/brain/projects/:id` — the saved view plus what the push achieved. */
export type ProjectBrainWriteResult = ProjectBrain & ApplyOutcome;

/** `POST /api/brain/projects/:id/apply` — the manual re-push into the project's worktrees. */
export interface ProjectBrainApplyResult extends ApplyOutcome {
  /** Card worktrees the text was written into. */
  cards?: number;
}

/**
 * One entry of Anthropic's official plugin marketplace, as the Skills screen shows it.
 * `installed` = the runner has it on disk right now; `enabled` = this install WANTS it (so a
 * Claude account added later gets it too).
 */
export interface PluginEntry {
  name: string;
  description?: string;
  /** Installs reported by the marketplace — the popularity signal the list sorts by. */
  installs?: number;
  installed: boolean;
  enabled: boolean;
}

/** `GET /api/plugins` — the official catalogue, marked up with this install's state. */
export interface PluginCatalog {
  marketplace: string;
  plugins: PluginEntry[];
}

/** `POST`/`DELETE /api/plugins/:name` — the new wanted list plus what the push achieved. */
export interface PluginWriteResult extends ApplyOutcome {
  enabled: string[];
}

/**
 * `GET /api/mcps/secrets` — which declared env vars / headers already have a value in the vault.
 * Booleans only: the values themselves never leave the server.
 */
export interface McpSecretsResponse {
  byMcp: Record<string, Record<string, boolean>>;
}

/** One TCP port listening inside the runner — `GET /api/preview/ports`. */
export interface PreviewPort {
  port: number;
  /** Where the server bound. Informational: the proxy reaches all of them. */
  address: "loopback" | "all" | "other";
  /** Best-effort process name ("node", "vite", …). */
  process?: string;
  pid?: number;
}
