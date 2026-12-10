import { Plugin, PluginSettingTab, SecretComponent, Setting, Notice, TFile, TFolder, TAbstractFile, App, requestUrl, Modal, Editor, MarkdownView, MarkdownFileInfo, CachedMetadata, RequestUrlResponse, Platform, Scope, normalizePath, getFrontMatterInfo, type SettingDefinitionItem } from 'obsidian';
import { openCreateSceneModal } from './sceneCreateModal';

interface MultimuseObsidianSettings {
	botApiUrl: string; // Bot HTTP API URL (hidden from user UI for security)
	pollInterval: number; // in minutes
	scenesFolder: string;
	basePath: string; // Obsidian Base file path (e.g., "RP Scenes/Roleplay Tracker.base")
	ownerId: string; // DEPRECATED: Auto-synced from API key, kept for backward compatibility
	userIds: string; // DEPRECATED: Auto-synced from API key, kept for backward compatibility
	enabled: boolean;
	/** Obsidian keychain secret id. Older installs may still store the raw key until load migrates it. */
	apiKey: string;
	cachedUserId: string; // Cached user ID from API key (auto-populated)
	trackRoleplay: boolean; // Whether to add Roleplay property from folder path
	trackIsActive: boolean; // Whether to add Is Active? property (defaulting to true)
	/** Whether to add Scene Date from StageHand / MultiMuse when known. */
	trackSceneDate: boolean;
	/** When enabled, Characters + Participants frontmatter push to the API (keyed by Link thread id). */
	obsidianSourceOfTruth: boolean;
	/** Create vault notes for *new* tracked threads after this is turned on (not existing history). */
	autoCreateFromTracker: boolean;
	/** True after the current tracker list has been snapshotted so auto-create will not backfill. */
	trackerImportSeeded: boolean;
	/** Thread ids already seen; auto-create files new ids, plus new StageHand hub scene names on a reused thread. */
	trackerSeenThreadIds: string[];
	/** Discord guild id -> folder under scenesFolder (e.g. "The Scarlet Compact"). */
	guildFolderMap: Record<string, string>;
	/** Discord guild id -> how new and imported scenes are nested under that folder. */
	guildFolderLayout: Record<string, SceneFolderLayout>;
	/** Discord guild id -> last known server name (settings UI). */
	guildNameCache: Record<string, string>;
}

type SceneFolderLayout = 'flat' | 'month' | 'character' | 'month-character' | 'character-month';

const SCENE_FOLDER_LAYOUT_OPTIONS: Record<SceneFolderLayout, string> = {
	flat: 'In the server folder',
	month: 'By month (2026-10)',
	character: 'By character',
	'month-character': 'Month, then character',
	'character-month': 'Character, then month',
};

function isSceneFolderLayout(value: string): value is SceneFolderLayout {
	return Object.keys(SCENE_FOLDER_LAYOUT_OPTIONS).includes(value);
}

function vaultPath(value: string): string {
	return normalizePath(value.trim());
}

/** Canonical API base URL (no trailing slash). Old IP:port configs are migrated to this on load. */
const MULTIMUSE_API_BASE = 'https://api.multimuse.app';

const DEFAULT_SETTINGS: MultimuseObsidianSettings = {
	botApiUrl: MULTIMUSE_API_BASE,
	pollInterval: 15,
	scenesFolder: 'RP Scenes',
	basePath: '',
	ownerId: '', // Deprecated - auto-synced from API key
	userIds: '', // Deprecated - auto-synced from API key
	enabled: true,
	apiKey: '',
	cachedUserId: '', // Auto-populated from API key
	trackRoleplay: true, // Default: extract Roleplay from folder path
	trackIsActive: true, // Default: add Is Active? property
	trackSceneDate: true, // Default: write Scene Date from StageHand when available
	obsidianSourceOfTruth: false,
	autoCreateFromTracker: false,
	trackerImportSeeded: false,
	trackerSeenThreadIds: [],
	guildFolderMap: {},
	guildFolderLayout: {},
	guildNameCache: {},
};

/** Obsidian keychain ids are lowercase letters, digits, and dashes. */
const KEYCHAIN_SECRET_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MULTIMUSE_KEYCHAIN_ID = 'multimuse-api-key';

interface KeychainStore {
	getSecret(id: string): string | null;
	setSecret(id: string, secret: string): void;
}

/** Resolve a settings value that is either a keychain id or a legacy plaintext key. */
function readKeychainSecret(storage: KeychainStore | null | undefined, stored: string): string {
	const raw = (stored || '').trim();
	if (!raw) return '';
	if (!storage) return raw;
	try {
		const value = storage.getSecret(raw);
		if (value != null && value !== '') return value;
	} catch {
		return KEYCHAIN_SECRET_ID.test(raw) ? '' : raw;
	}
	if (!KEYCHAIN_SECRET_ID.test(raw)) return raw;
	return '';
}

/**
 * Move a plaintext API key into the Obsidian keychain.
 * Returns the id to save in plugin settings.
 */
function migratePlaintextToKeychain(storage: KeychainStore | null | undefined, stored: string, preferredId: string): string {
	const raw = (stored || '').trim();
	if (!raw || !storage) return raw;
	try {
		if (storage.getSecret(raw) != null) return raw;
		if (KEYCHAIN_SECRET_ID.test(raw)) return raw;
		const id = claimKeychainId(storage, preferredId, raw);
		if (storage.getSecret(id) !== raw) storage.setSecret(id, raw);
		return id;
	} catch (error) {
		console.error('Could not store API key in the Obsidian keychain', error);
		return raw;
	}
}

function claimKeychainId(storage: KeychainStore, preferredId: string, secret: string): string {
	const existing = storage.getSecret(preferredId);
	if (existing == null || existing === secret) return preferredId;
	const imported = `${preferredId}-imported`;
	const importedExisting = storage.getSecret(imported);
	if (importedExisting == null || importedExisting === secret) return imported;
	return `${preferredId}-${Date.now().toString(36)}`;
}

interface MuseInfo {
	name: string;
	trigger: string;
	tags: string;
	owner_id: number;
	is_shared: boolean;
	muse_id?: string | null; // Optional: for API calls (alias-safe)
}

type FrontmatterData = Record<string, unknown>;
type FrontmatterValue = string | number | boolean | string[];

interface AuthMeResponse {
	user_id?: string | number;
}

interface MusesListResponse {
	muses?: MuseInfo[];
}

interface SceneState {
	replied?: boolean | string | null;
	is_from_character?: boolean | string | null;
	timestamp?: string | null;
	your_last_post?: string | null;
	posted_since_count?: number | null;
	initializing?: boolean;
	source?: string;
	v2_readers?: boolean;
	muse_id?: string | null;
	current_turn_muse_id?: string | null;
	current_turn_slot?: number | null;
	participants?: number | null;
	roster?: unknown[] | null;
}

interface SceneQueryResponse {
	tracked?: boolean;
	v2_readers?: boolean;
	state?: SceneState | null;
	scene?: SceneState | null;
}

interface TrackedThread {
	thread_id: string | number;
	muse_name?: string;
	muse_names?: string[];
	participants?: number | string;
	scene_path?: string;
	scene_paths?: string[];
	guild_id?: string | number | null;
	guild_name?: string | null;
	thread_name?: string;
	scene_name?: string;
	/** StageHand in-fiction date from MultiMuse tracker (optional). */
	scene_date?: string;
	archived?: boolean | null;
}

interface TrackedThreadsResponse {
	threads?: TrackedThread[];
}

interface GuildMember {
	id: string;
	username: string;
	display_name: string;
}

interface GuildMembersResponse {
	members?: GuildMember[];
}

interface ApiErrorBody {
	message?: string;
}

interface MuseWrappersResolveResponse {
	header?: string;
	footer?: string;
	muse_id?: string | null;
}

const DISCORD_MESSAGE_BUDGET = 2000;
/** Max wait for an in-flight poll to yield before posting (posts must not block on long polls). */
const POLL_YIELD_MS = 600;
/** Debounce vault modify/create handlers so autosave does not stack scene API calls. */
const SCENE_CHANGE_DEBOUNCE_MS = 2500;
/** Longer debounce when pushing metadata as source of truth (reduces Discord-side work). */
const SCENE_METADATA_DEBOUNCE_MS = 8000;
/** Minimum gap between scenes/query polls for the same file (avoids Discord history scans). */
const SCENE_QUERY_COOLDOWN_MS = 45000;
/** Pause between scenes during batch poll. */
const POLL_SCENE_DELAY_MS = 500;

/** Mirrors MultiMuse core/post_wrappers.compose_chunk_for_send (single-chunk Send as Muse). */
function composeChunkForSend(
	chunk: string,
	headerBody: string,
	footerBody: string,
	budget = DISCORD_MESSAGE_BUDGET
): string {
	const museHeader = headerBody || '';
	const museFooter = footerBody || '';
	const reserved = museHeader.length + museFooter.length;
	const icBudget = Math.max(0, budget - reserved);
	const icSlice = chunk ? chunk.slice(0, icBudget) : '';

	const parts: string[] = [];
	if (museHeader) {
		parts.push(museHeader);
	}
	if (icSlice) {
		if (parts.length > 0 && !parts[parts.length - 1].endsWith('\n') && !icSlice.startsWith('\n')) {
			parts.push('\n');
		}
		parts.push(icSlice);
	} else if (parts.length === 0) {
		parts.push('');
	}
	if (museFooter) {
		const bodySoFar = parts.join('');
		if (bodySoFar && !bodySoFar.endsWith('\n')) {
			parts.push('\n');
		}
		parts.push(museFooter);
	}
	return parts.join('');
}

function canPreapplyWrappers(ic: string, header: string, footer: string): boolean {
	const composed = composeChunkForSend(ic, header, footer);
	return composed.length <= DISCORD_MESSAGE_BUDGET;
}

function parseJson<T>(text: string): T {
	return JSON.parse(text) as T;
}

function readApiErrorMessage(response: RequestUrlResponse): string {
	const text = (response.text || '').trim();
	if (!text) {
		return `HTTP ${response.status}`;
	}
	const looksHtml = text.startsWith('<') || /^<!doctype html/i.test(text);
	if (looksHtml) {
		return `MultiMuse API returned a web page instead of JSON (HTTP ${response.status}). The API may be down, or a live tracker connection failed in front of it.`;
	}
	try {
		const data = JSON.parse(text) as ApiErrorBody;
		if (typeof data.message === 'string' && data.message.trim()) {
			return data.message;
		}
	} catch {
		/* use a short raw snippet */
	}
	return text.replace(/\s+/g, ' ').slice(0, 180) || `HTTP ${response.status}`;
}

function getErrorMessage(error: unknown): string {
	if (error && typeof error === 'object') {
		const details = error as { message?: unknown; text?: unknown };
		if (typeof details.message === 'string') return details.message;
		if (typeof details.text === 'string') return details.text;
	}
	return 'Unknown error';
}

function frontmatterValueToString(value: unknown, fallback = ''): string {
	if (value === null || value === undefined) return fallback;
	if (typeof value === 'string') return value;
	if (typeof value === 'number' || typeof value === 'boolean') return String(value);
	return fallback;
}

function sortNamesAlphabetically(names: string[]): string[] {
	return [...names].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

function sortMusesAlphabetically(muses: MuseInfo[]): MuseInfo[] {
	return [...muses].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}

function museDisplayName(muse: MuseInfo): string {
	return (muse.name || '').trim() || '?';
}

/** Pretty-print muse tags the same way Discord duplicate labels do. */
function formatMuseTagsLabel(tags: string): string {
	return tags
		.split(',')
		.map((tag) => tag.trim())
		.filter((tag) => tag.length > 0)
		.join(', ');
}

/**
 * Duplicate names get `(tags)` or `(1)` / `(2)` — same rules as MultiMuse
 * `display_labels_for_proxies` in the Discord client.
 */
function displayLabelsForMuses(muses: MuseInfo[]): string[] {
	const nameCounts: Record<string, number> = {};
	for (const muse of muses) {
		const name = museDisplayName(muse);
		nameCounts[name] = (nameCounts[name] || 0) + 1;
	}
	const nameUsed: Record<string, number> = {};
	return muses.map((muse) => {
		const name = museDisplayName(muse);
		if ((nameCounts[name] || 0) <= 1) {
			return name;
		}
		const tags = formatMuseTagsLabel(muse.tags || '');
		if (tags) {
			return `${name} (${tags})`.slice(0, 100);
		}
		nameUsed[name] = (nameUsed[name] || 0) + 1;
		return `${name} (${nameUsed[name]})`;
	});
}

function museNamesEqual(a: string, b: string): boolean {
	return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function museLabelInList(muses: MuseInfo[], muse: MuseInfo | undefined, fallback: string): string {
	if (!muse) {
		return fallback;
	}
	const index = muses.indexOf(muse);
	if (index < 0) {
		return museDisplayName(muse);
	}
	return displayLabelsForMuses(muses)[index] || museDisplayName(muse);
}

function musesLookLikeSameCopy(a: MuseInfo, b: MuseInfo): boolean {
	if (a.muse_id && b.muse_id) {
		return a.muse_id === b.muse_id;
	}
	return museNamesEqual(a.name, b.name)
		&& formatMuseTagsLabel(a.tags || '').toLowerCase() === formatMuseTagsLabel(b.tags || '').toLowerCase();
}

function metadataFingerprint(characters: string[], participants: number): string {
	return `${sortNamesAlphabetically(characters).join('\x1f')}|${participants}`;
}

function isVaultScenePath(path: unknown): path is string {
	if (typeof path !== 'string') {
		return false;
	}
	const trimmed = path.trim();
	if (!trimmed) {
		return false;
	}
	return !/^(https?:\/\/|discord:\/\/)/i.test(trimmed);
}

function characterFolderName(name: string): string {
	const trimmed = name.trim();
	if (!trimmed || trimmed.toLowerCase() === 'unknown') return '';
	const cleaned = trimmed
		.replace(/[\\/:*?"<>|#[\]]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 80);
	return cleaned;
}

function sanitizeNoteTitle(name: string): string {
	const cleaned = name
		.replace(/[\\/:*?"<>|#[\]]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 120);
	return cleaned || 'Untitled scene';
}

/** StageHand titles often end with `` - June 08, 2026`` (same rule as MultiMuse storyline sync). */
function extractSceneDateFromLabel(label: string): string {
	const text = (label || '').trim();
	if (!text) return '';
	const dashIdx = text.lastIndexOf(' - ');
	if (dashIdx < 0) return '';
	const suffix = text.slice(dashIdx + 3).trim();
	if (!suffix) return '';
	if (/\b\d{4}\b/.test(suffix) || /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i.test(suffix)) {
		return suffix.slice(0, 120);
	}
	return '';
}

/** Freeform StageHand display date (kept as ``Scene Date``). */
const SCENE_DATE_KEY = 'Scene Date';
/**
 * Gregorian ISO twin for Calendar Bases (Obsidian date property).
 * No spaces — Calendar Bases ``getAsPropertyId`` / drag-update expect ``note.PropName``.
 */
const SCENE_DATE_ISO_KEY = 'SceneDate';
/** Legacy key written by an earlier pass; migrated to {@link SCENE_DATE_ISO_KEY}. */
const SCENE_DATE_ISO_LEGACY_KEY = 'Scene Date ISO';

/**
 * Best-effort Gregorian ``YYYY-MM-DD`` for Calendar Bases.
 * Returns empty for fantasy / custom-calendar labels that Date.parse cannot map.
 */
function sceneDateToIso(raw: string): string {
	const value = (raw || '').trim();
	if (!value) return '';
	const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ].*)?$/.exec(value);
	if (iso) {
		return `${iso[1]}-${iso[2]}-${iso[3]}`;
	}
	const parsed = Date.parse(value);
	if (!Number.isFinite(parsed)) return '';
	const d = new Date(parsed);
	const year = d.getFullYear();
	if (year < 1000 || year > 9999) return '';
	const month = String(d.getMonth() + 1).padStart(2, '0');
	const day = String(d.getDate()).padStart(2, '0');
	return `${year}-${month}-${day}`;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** True when a note basename is this scene title, including "Title 2" copies from uniqueSceneFilePath. */
function noteBasenameMatchesSceneTitle(basename: string, title: string): boolean {
	if (basename === title) {
		return true;
	}
	return new RegExp(`^${escapeRegExp(title)} \\d+$`).test(basename);
}

function discordThreadUrl(guildId: string, threadId: string): string {
	return `https://discord.com/channels/${guildId}/${threadId}`;
}

function isUsableGuildId(guildId: string): boolean {
	return /^\d+$/.test(guildId) && guildId !== '0';
}

function yamlNeedsQuotes(value: string): boolean {
	return /[:#]|^\s|\s$/.test(value)
		|| value === ''
		|| value === 'true'
		|| value === 'false'
		|| value === 'null';
}

function formatFrontmatterScalar(value: string | number | boolean): string {
	if (typeof value === 'string') {
		return yamlNeedsQuotes(value) ? JSON.stringify(value) : value;
	}
	return String(value);
}

function frontmatterBodiesMatch(before: string, after: string): boolean {
	const beforeInfo = getFrontMatterInfo(before);
	const afterInfo = getFrontMatterInfo(after);
	const beforeBody = beforeInfo.exists ? before.slice(beforeInfo.contentStart) : before;
	const afterBody = afterInfo.exists ? after.slice(afterInfo.contentStart) : after;
	return beforeBody === afterBody;
}

/**
 * Change one scalar frontmatter key and leave the note body byte-for-byte.
 * Returns null when the splice would eat the body (the failure that wiped open scenes).
 */
function setFrontmatterScalar(content: string, key: string, value: string | number | boolean): string | null {
	const rendered = formatFrontmatterScalar(value);
	const info = getFrontMatterInfo(content);
	const newline = content.includes('\r\n') ? '\r\n' : '\n';
	let next: string;
	if (!info.exists) {
		next = `---${newline}${key}: ${rendered}${newline}---${newline}${content}`;
	} else {
		const block = content.slice(info.from, info.to);
		const pattern = new RegExp(`^(["']?)${escapeRegExp(key)}\\1[ \\t]*:[^\\n]*$`, 'm');
		const nextBlock = pattern.test(block)
			? block.replace(pattern, `${key}: ${rendered}`)
			: `${block.replace(/\s+$/, '')}${newline}${key}: ${rendered}${newline}`;
		if (nextBlock === block) {
			return content;
		}
		next = content.slice(0, info.from) + nextBlock + content.slice(info.to);
	}
	if (!frontmatterBodiesMatch(content, next)) {
		return null;
	}
	return next;
}

function offsetToEditorPos(content: string, offset: number): { line: number; ch: number } {
	let line = 0;
	let lineStart = 0;
	const end = Math.min(offset, content.length);
	for (let i = 0; i < end; i++) {
		if (content.charCodeAt(i) === 10) {
			line++;
			lineStart = i + 1;
		}
	}
	return { line, ch: end - lineStart };
}

export default class MultimuseObsidian extends Plugin {
	settings: MultimuseObsidianSettings;
	pollIntervalId: number | null = null;
	/** Faster import tick while auto-create is on (separate from Replied? poll). */
	trackerImportIntervalId: number | null = null;
	/** Bumped to cancel an in-flight poll when the user posts as muse (frees API for POST). */
	pollGeneration = 0;
	isPollRunning = false;
	/** Resolves when the current poll batch finishes (Send as Muse only yields briefly). */
	pollRunPromise: Promise<void> | null = null;
	/** Serializes poll GETs so they do not stack many concurrent calls to the API host. */
	private pollGetChain: Promise<void> = Promise.resolve();
	/** Per-path debounce timers for vault scene modify/create (avoids API pile-up while editing). */
	private sceneChangeDebounceTimers = new Map<string, number>();
	/** Per-path cooldown: last scenes/query time (reduces Discord API load on the bot). */
	private sceneQueryCooldownUntil = new Map<string, number>();
	museCache: Map<string, MuseInfo[]> = new Map(); // user_id (as string) -> muses
	recentlyCreatedFiles: Set<string> = new Set(); // Track recently created files to skip immediate checking
	// Cache of last-seen "Is Active?" value per scene path so we only sync when the user actually toggles it.
	// This prevents Obsidian from resurrecting scenes that StageHand or the bot have already ended/removed.
	sceneActiveCache: Map<string, boolean> = new Map();
	/** Last Characters+Participants fingerprint pushed per scene path (avoids API spam). */
	sceneMetadataSyncCache: Map<string, string> = new Map();
	/** True while the Create New Scene UI flow is running (blocks vault handlers from touching other notes). */
	sceneCreationInProgress = false;
	/** Swallows Enter between wizard modals so it cannot reach the editor. */
	sceneCreationKeymapScope: Scope | null = null;
	/** Last non-empty editor selection — mobile toolbar taps often clear the live selection. */
	private lastEditorSelection = '';
	/** Live tracker socket so auto-create does not wait for poll. */
	private trackerEventsSocket: WebSocket | null = null;
	private trackerEventsReconnectTimer: number | null = null;
	private trackerEventsBackoffMs = 15000;
	private trackerEventsShouldRun = false;
	private trackerEventsEverReady = false;
	private trackerEventsFailCount = 0;
	private pendingLiveCreates = new Map<string, { thread: TrackedThread; timer: number }>();
	/** Serializes tracker imports so a live event and a poll cannot each create a note. */
	private importChain: Promise<void> = Promise.resolve();

	async onload() {
		await this.loadSettings();

		// Add settings tab
		this.addSettingTab(new MultimuseObsidianSettingTab(this.app, this));

		// Warm auth + muse cache in background so onload does not block the editor
		if (this.getApiKey()) {
			void this.getUserIdFromApiKey().then(() => {
				void this.syncMuses();
				this.syncTrackerLiveConnection();
			});
		}

		// Start polling if enabled (first poll deferred so startup stays responsive)
		if (this.getApiKey() && (this.settings.enabled || this.settings.autoCreateFromTracker)) {
			this.startPolling({ deferInitialCheck: true });
		}

		// Add command to manually check now
		this.addCommand({
			id: 'check-discord-threads',
			name: 'Check Discord threads now',
			callback: () => {
				void this.checkAllThreads({ force: true });
			}
		});

		// Add command to toggle polling
		this.addCommand({
			id: 'toggle-polling',
			name: 'Toggle Discord polling',
			callback: () => {
				this.settings.enabled = !this.settings.enabled;
				void this.saveSettings();
				if (this.settings.enabled || this.settings.autoCreateFromTracker) {
					this.startPolling();
				} else {
					this.stopPolling();
				}
				new Notice(this.settings.enabled ? 'Discord polling enabled' : 'Discord polling disabled');
			}
		});

		// Add command to create new scene (icon for mobile toolbar; ribbon on desktop)
		this.addCommand({
			id: 'create-scene',
			name: 'Create new scene',
			icon: 'file-plus',
			callback: () => {
				void this.createNewScene();
			}
		});

		this.addCommand({
			id: 'import-unfiled-tracked-scenes',
			name: 'Import unfiled tracked scenes',
			icon: 'download',
			callback: () => {
				void this.importUnfiledTrackedScenesNow();
			}
		});

		this.addCommand({
			id: 'fill-blank-scene-dates',
			name: 'Fill blank Scene Dates from tracker',
			icon: 'calendar',
			callback: () => {
				void this.fillBlankSceneDatesNow();
			}
		});

		if (!Platform.isMobile) {
			this.addRibbonIcon('file-plus', 'Create new scene', () => {
				void this.createNewScene();
			});
		}

		// First-time vault layout: scenes folder + Base (.base or .md) from settings
		this.addCommand({
			id: 'initialize-multimuse-workspace',
			name: 'Initialize MultiMuse workspace',
			callback: () => {
				void this.initializeMultimuseWorkspace();
			}
		});

		// Editor commands (editorCallback + icon) so they appear on the mobile toolbar
		this.addCommand({
			id: 'insert-mention',
			name: 'Insert @ mention',
			icon: 'at-sign',
			editorCallback: (editor, ctx) => {
				const file = this.resolveEditorFile(ctx);
				if (!file) {
					new Notice('Open a scene note (with link in frontmatter) and try again.');
					return;
				}
				void this.insertMentionAtCursor(editor, file);
			}
		});

		this.addCommand({
			id: 'send-as-muse',
			name: 'Send as muse',
			icon: 'message-square',
			editorCallback: (editor, ctx) => {
				this.rememberEditorSelection(editor);
				const file = this.resolveEditorFile(ctx);
				if (!file) {
					new Notice('Open a scene note (with link in frontmatter) and try again.');
					return;
				}
				void this.sendSelectionAsMuse(editor, file);
			}
		});

		// Watch for scene file creation/modification to check state
		this.registerEvent(
			this.app.vault.on('modify', async (file) => {
				if (file instanceof TFile && file.extension === 'md') {
					await this.handleSceneFileChange(file);
				}
			})
		);

		this.registerEvent(
			this.app.vault.on('create', async (file) => {
				if (file instanceof TFile && file.extension === 'md') {
					await this.handleSceneFileChange(file);
				}
			})
		);

		this.registerEvent(
			this.app.workspace.on('editor-change', (editor) => {
				this.rememberEditorSelection(editor);
			})
		);

		// Selection menu (desktop right-click / mobile select overflow)
		this.registerEvent(
			this.app.workspace.on('editor-menu', (menu, editor, view) => {
				this.rememberEditorSelection(editor);
				menu.addItem((item) => {
					item.setTitle('Insert @ mention')
						.setIcon('at-sign')
						.onClick(async () => {
							const file = this.resolveEditorFile(view);
							if (!file) {
								new Notice('Open a scene note (with link in frontmatter) and try again.');
								return;
							}
							await this.insertMentionAtCursor(editor, file);
						});
				});
				menu.addItem((item) => {
					item.setTitle('Send as muse')
						.setIcon('message-square')
						.onClick(async () => {
							const file = this.resolveEditorFile(view);
							if (!file) {
								new Notice('Open a scene note (with link in frontmatter) and try again.');
								return;
							}
							await this.sendSelectionAsMuse(editor, file);
						});
				});
			})
		);
	}

	onunload() {
		this.trackerEventsShouldRun = false;
		this.disconnectTrackerLiveConnection();
		this.stopPolling();
		for (const timerId of this.sceneChangeDebounceTimers.values()) {
			window.clearTimeout(timerId);
		}
		this.sceneChangeDebounceTimers.clear();
	}

	async loadSettings() {
		const loaded: unknown = await this.loadData();
		const savedSettings = loaded && typeof loaded === 'object'
			? loaded as Partial<MultimuseObsidianSettings>
			: {};
		this.settings = Object.assign({}, DEFAULT_SETTINGS, savedSettings);
		if (!this.settings.guildFolderMap || typeof this.settings.guildFolderMap !== 'object') {
			this.settings.guildFolderMap = {};
		}
		if (!this.settings.guildFolderLayout || typeof this.settings.guildFolderLayout !== 'object') {
			this.settings.guildFolderLayout = {};
		}
		for (const guildId of Object.keys(this.settings.guildFolderLayout)) {
			const layout = this.settings.guildFolderLayout[guildId];
			if (!isSceneFolderLayout(layout)) {
				delete this.settings.guildFolderLayout[guildId];
			}
		}
		if (!this.settings.guildNameCache || typeof this.settings.guildNameCache !== 'object') {
			this.settings.guildNameCache = {};
		}
		if (!Array.isArray(this.settings.trackerSeenThreadIds)) {
			this.settings.trackerSeenThreadIds = [];
		}
		if (typeof this.settings.trackerImportSeeded !== 'boolean') {
			this.settings.trackerImportSeeded = false;
		}
		if (typeof this.settings.autoCreateFromTracker !== 'boolean') {
			this.settings.autoCreateFromTracker = false;
		}
		if (typeof this.settings.trackSceneDate !== 'boolean') {
			this.settings.trackSceneDate = true;
		}
		const folderMap: Record<string, string> = this.settings.guildFolderMap;
		for (const guildId of Object.keys(folderMap)) {
			const folder = folderMap[guildId];
			if (typeof folder !== 'string' || guildId === '0' || /^Server \d+$/i.test(folder)) {
				delete folderMap[guildId];
			}
		}
		// Ensure botApiUrl always uses default if empty or not set
		if (!this.settings.botApiUrl || this.settings.botApiUrl.trim() === '') {
			this.settings.botApiUrl = DEFAULT_SETTINGS.botApiUrl;
		} else {
			// Migrate old URLs to api.multimuse.app (non-breaking update after server/hostname change)
			const u = this.settings.botApiUrl.trim();
			const isOldUrl =
				u.includes(':9056') ||
				u === 'http://216.201.73.233:9056' ||
				/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/i.test(u);
			if (isOldUrl && u !== MULTIMUSE_API_BASE) {
				this.settings.botApiUrl = MULTIMUSE_API_BASE;
				await this.saveSettings();
			}
		}
		const migratedKey = migratePlaintextToKeychain(this.app.secretStorage, this.settings.apiKey, MULTIMUSE_KEYCHAIN_ID);
		if (migratedKey !== this.settings.apiKey) {
			this.settings.apiKey = migratedKey;
			await this.saveSettings();
			new Notice('MultiMuse API key moved to the Obsidian keychain.');
		}
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	/** Bearer token from the Obsidian keychain, or a legacy plaintext key. */
	getApiKey(): string {
		return readKeychainSecret(this.app.secretStorage, this.settings.apiKey);
	}

	startPolling(opts?: { deferInitialCheck?: boolean }) {
		this.stopPolling();

		const intervalMs = this.settings.pollInterval * 60 * 1000;
		this.pollIntervalId = window.setInterval(() => {
			void this.checkAllThreads();
		}, intervalMs);

		if (this.settings.autoCreateFromTracker) {
			this.trackerImportIntervalId = window.setInterval(() => {
				void this.pollNewTrackedThreads();
			}, 60_000);
		}

		if (!opts?.deferInitialCheck) {
			void this.checkAllThreads();
		} else {
			window.setTimeout((): void => {
				void this.checkAllThreads();
			}, 45_000);
		}
	}

	/** Serialize background GETs so they do not stack many concurrent calls to the API host. */
	private enqueuePollGet<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.pollGetChain.then(() => fn());
		this.pollGetChain = run.then((): void => undefined, (): void => undefined);
		return run;
	}

	/** Cancel in-flight poll work and drop queued poll GETs so Send as Muse can proceed. */
	private prioritizePostOverPolling(): void {
		this.pollGeneration++;
		this.pollGetChain = Promise.resolve();
	}

	/** Brief yield for the current poll loop to exit; never block posts on a full poll batch. */
	private async yieldPollSlot(maxWaitMs = POLL_YIELD_MS): Promise<void> {
		this.prioritizePostOverPolling();
		if (this.pollRunPromise === null) {
			return;
		}
		await Promise.race([
			this.pollRunPromise.catch((): void => undefined),
			new Promise<void>((resolve) => window.setTimeout(resolve, maxWaitMs)),
		]);
	}

	private async apiPostJson(
		path: string,
		body: Record<string, unknown>
	): Promise<RequestUrlResponse> {
		return await requestUrl({
			url: `${this.getBotApiUrl()}${path}`,
			method: 'POST',
			headers: this.getApiHeaders(),
			body: JSON.stringify({ ...body, fast: true }),
			throw: false
		});
	}

	stopPolling() {
		if (this.pollIntervalId !== null) {
			window.clearInterval(this.pollIntervalId);
			this.pollIntervalId = null;
		}
		if (this.trackerImportIntervalId !== null) {
			window.clearInterval(this.trackerImportIntervalId);
			this.trackerImportIntervalId = null;
		}
	}

	/**
	 * Get the bot API URL, falling back to default if not set.
	 * @returns Bot API URL string
	 */
	getBotApiUrl(): string {
		const base = !this.settings.botApiUrl || this.settings.botApiUrl.trim() === ''
			? DEFAULT_SETTINGS.botApiUrl
			: this.settings.botApiUrl.trim();
		return base.replace(/\/+$/, ''); // no trailing slash
	}

	getEventsWsUrl(): string {
		return `${this.getBotApiUrl().replace(/^http/i, 'ws')}/api/v1/events`;
	}

	resetTrackerLiveConnection(): void {
		this.trackerEventsFailCount = 0;
		this.trackerEventsEverReady = false;
		this.trackerEventsBackoffMs = 15000;
		this.syncTrackerLiveConnection();
	}

	syncTrackerLiveConnection(): void {
		const shouldRun = !!(
			this.settings.autoCreateFromTracker
			&& this.getApiKey()
			&& this.settings.cachedUserId
		);
		this.trackerEventsShouldRun = shouldRun;
		if (!shouldRun) {
			this.disconnectTrackerLiveConnection();
			return;
		}
		if (this.trackerEventsFailCount >= 2 && !this.trackerEventsEverReady) {
			return;
		}
		if (this.trackerEventsSocket && (this.trackerEventsSocket.readyState === WebSocket.OPEN || this.trackerEventsSocket.readyState === WebSocket.CONNECTING)) {
			return;
		}
		this.connectTrackerLiveConnection();
	}

	private disconnectTrackerLiveConnection(): void {
		if (this.trackerEventsReconnectTimer != null) {
			window.clearTimeout(this.trackerEventsReconnectTimer);
			this.trackerEventsReconnectTimer = null;
		}
		for (const pending of this.pendingLiveCreates.values()) {
			window.clearTimeout(pending.timer);
		}
		this.pendingLiveCreates.clear();
		const socket = this.trackerEventsSocket;
		this.trackerEventsSocket = null;
		if (socket) {
			try {
				socket.close();
			} catch {
				/* already closed */
			}
		}
	}

	private scheduleTrackerLiveReconnect(): void {
		if (!this.trackerEventsShouldRun || !this.trackerEventsEverReady) {
			return;
		}
		if (this.trackerEventsReconnectTimer != null) {
			return;
		}
		const delay = this.trackerEventsBackoffMs;
		this.trackerEventsBackoffMs = Math.min(this.trackerEventsBackoffMs * 2, 5 * 60_000);
		this.trackerEventsReconnectTimer = window.setTimeout(() => {
			this.trackerEventsReconnectTimer = null;
			if (this.trackerEventsShouldRun) {
				this.connectTrackerLiveConnection();
			}
		}, delay);
	}

	private connectTrackerLiveConnection(): void {
		if (!this.trackerEventsShouldRun || !this.getApiKey()) {
			return;
		}
		if (this.trackerEventsFailCount >= 2 && !this.trackerEventsEverReady) {
			return;
		}
		if (this.trackerEventsSocket && (this.trackerEventsSocket.readyState === WebSocket.OPEN || this.trackerEventsSocket.readyState === WebSocket.CONNECTING)) {
			return;
		}
		let socket: WebSocket;
		try {
			socket = new WebSocket(this.getEventsWsUrl());
		} catch {
			this.trackerEventsFailCount += 1;
			this.scheduleTrackerLiveReconnect();
			return;
		}
		this.trackerEventsSocket = socket;
		socket.addEventListener('open', () => {
			if (this.trackerEventsSocket !== socket) {
				return;
			}
			try {
				socket.send(JSON.stringify({ type: 'auth', token: this.getApiKey() }));
			} catch {
				socket.close();
			}
		});
		socket.addEventListener('message', (event) => {
			if (this.trackerEventsSocket !== socket) {
				return;
			}
			this.handleTrackerLiveMessage(event.data);
		});
		socket.addEventListener('close', () => {
			if (this.trackerEventsSocket !== socket) {
				return;
			}
			this.trackerEventsSocket = null;
			if (!this.trackerEventsEverReady) {
				this.trackerEventsFailCount += 1;
				if (this.trackerEventsFailCount >= 2) {
					this.trackerEventsShouldRun = false;
					return;
				}
			}
			this.scheduleTrackerLiveReconnect();
		});
		socket.addEventListener('error', () => {
			try {
				socket.close();
			} catch {
				/* ignore */
			}
		});
	}

	private handleTrackerLiveMessage(raw: unknown): void {
		if (typeof raw !== 'string' || !raw) {
			return;
		}
		let data: { type?: string } & TrackedThread;
		try {
			data = JSON.parse(raw) as { type?: string } & TrackedThread;
		} catch {
			return;
		}
		if (data.type === 'ready' || data.type === 'pong') {
			if (data.type === 'ready') {
				this.trackerEventsEverReady = true;
				this.trackerEventsFailCount = 0;
				this.trackerEventsBackoffMs = 15000;
			}
			return;
		}
		if (data.type !== 'thread_tracked') {
			return;
		}
		const threadId = String(data.thread_id || '').trim();
		if (!threadId) {
			return;
		}
		const existing = this.pendingLiveCreates.get(threadId);
		const merged = existing ? this.mergeTrackedThreads(existing.thread, data) : data;
		if (existing) {
			window.clearTimeout(existing.timer);
		}
		const timer = window.setTimeout(() => {
			this.pendingLiveCreates.delete(threadId);
			void this.createNoteFromLiveTrackerEvent(merged);
		}, 1500);
		this.pendingLiveCreates.set(threadId, { thread: merged, timer });
	}

	private preferredLiveSceneName(a: TrackedThread, b: TrackedThread): string | undefined {
		const discordName = (b.thread_name || a.thread_name || '').trim();
		for (const candidate of [b.scene_name, a.scene_name]) {
			const scene = (candidate || '').trim();
			if (!scene || /^Thread \d+$/i.test(scene)) {
				continue;
			}
			if (!discordName || scene !== discordName) {
				return scene;
			}
		}
		return (b.scene_name || a.scene_name || '').trim() || undefined;
	}

	private mergeTrackedThreads(a: TrackedThread, b: TrackedThread): TrackedThread {
		const names = [...new Set([
			...this.trackedThreadCharacters(a),
			...this.trackedThreadCharacters(b),
		])];
		const participantsA = typeof a.participants === 'number' ? a.participants : parseInt(String(a.participants || '0'), 10);
		const participantsB = typeof b.participants === 'number' ? b.participants : parseInt(String(b.participants || '0'), 10);
		const sceneDate = (b.scene_date || a.scene_date || '').trim() || undefined;
		return {
			...a,
			...b,
			muse_name: names[0] || b.muse_name || a.muse_name,
			muse_names: names,
			guild_name: b.guild_name || a.guild_name,
			thread_name: b.thread_name || a.thread_name,
			scene_name: this.preferredLiveSceneName(a, b),
			scene_date: sceneDate,
			participants: Math.max(
				!isNaN(participantsA) ? participantsA : 0,
				!isNaN(participantsB) ? participantsB : 0,
				names.length,
				2
			),
		};
	}

	private trackedSceneDate(thread: TrackedThread | null | undefined): string {
		const direct = String(thread?.scene_date || '').trim().slice(0, 120);
		if (direct) return direct;
		for (const label of [thread?.scene_name, thread?.thread_name]) {
			const extracted = extractSceneDateFromLabel(String(label || ''));
			if (extracted) return extracted;
		}
		return '';
	}

	private frontmatterSceneDate(frontmatter: FrontmatterData | null | undefined): string {
		if (!frontmatter) return '';
		return frontmatterValueToString(frontmatter[SCENE_DATE_KEY], '').trim();
	}

	private frontmatterSceneDateIso(frontmatter: FrontmatterData | null | undefined): string {
		if (!frontmatter) return '';
		const current = frontmatterValueToString(frontmatter[SCENE_DATE_ISO_KEY], '').trim();
		if (current) return current;
		return frontmatterValueToString(frontmatter[SCENE_DATE_ISO_LEGACY_KEY], '').trim();
	}

	/** Attach Gregorian ISO twin when the freeform Scene Date is Date.parse-able. */
	private attachSceneDateIso(
		frontmatter: Record<string, FrontmatterValue>,
		sceneDate: string,
	): void {
		const iso = sceneDateToIso(sceneDate);
		if (iso) {
			frontmatter[SCENE_DATE_ISO_KEY] = iso;
		}
	}

	/** Best-effort Scene Date lookup for Create New Scene when the thread is already tracked. */
	private async lookupTrackedSceneDate(threadId: string): Promise<string> {
		const id = String(threadId || '').trim();
		if (!id || !this.settings.trackSceneDate || !this.getApiKey()) {
			return '';
		}
		const userId = await this.getPrimaryUserId();
		if (!userId) {
			return '';
		}
		try {
			const trackedUrl = `${this.getBotApiUrl()}/api/v1/threads/tracked?user_id=${userId}`;
			const trackedResponse = await requestUrl({
				url: trackedUrl,
				method: 'GET',
				headers: this.getApiHeaders(),
				throw: false,
			});
			if (trackedResponse.status !== 200) {
				return '';
			}
			const trackedData = parseJson<TrackedThreadsResponse>(trackedResponse.text);
			const threads = Array.isArray(trackedData.threads) ? trackedData.threads : [];
			const match = threads.find((thread) => String(thread.thread_id || '').trim() === id);
			return this.trackedSceneDate(match);
		} catch {
			return '';
		}
	}

	/**
	 * Write freeform Scene Date and, when Gregorian-parseable, SceneDate for Calendar Bases.
	 * Never overwrites an existing Scene Date; fills blank ISO from the freeform value.
	 */
	private async applySceneDateFrontmatter(
		file: TFile,
		frontmatter: FrontmatterData | null | undefined,
		sceneDate: string,
		opts?: { forceWriteOnCreate?: boolean }
	): Promise<boolean> {
		if (!this.settings.trackSceneDate) {
			return false;
		}
		const dateVal = sceneDate.trim().slice(0, 120);
		const current = this.frontmatterSceneDate(frontmatter);
		const canonicalIso = frontmatter
			? frontmatterValueToString(frontmatter[SCENE_DATE_ISO_KEY], '').trim()
			: '';
		const legacyIso = frontmatter
			? frontmatterValueToString(frontmatter[SCENE_DATE_ISO_LEGACY_KEY], '').trim()
			: '';
		let changed = false;

		if (dateVal) {
			if (!current || opts?.forceWriteOnCreate) {
				if (current !== dateVal) {
					await this.updateFrontmatter(file, SCENE_DATE_KEY, dateVal);
					changed = true;
				}
			}
		}

		const sourceForIso = (current || dateVal).trim();
		const iso = sceneDateToIso(sourceForIso) || legacyIso;
		const shouldWriteIso =
			Boolean(iso) &&
			(opts?.forceWriteOnCreate || !canonicalIso) &&
			canonicalIso !== iso;
		if (shouldWriteIso) {
			await this.updateFrontmatter(file, SCENE_DATE_ISO_KEY, iso);
			changed = true;
		}
		return changed;
	}

	private async createNoteFromLiveTrackerEvent(thread: TrackedThread): Promise<void> {
		if (!this.settings.autoCreateFromTracker) {
			return;
		}
		const userId = await this.getPrimaryUserId();
		if (!userId) {
			return;
		}
		const created = await this.importUnfiledTrackedThreads([thread], userId, { mode: 'live' });
		if (created > 0) {
			new Notice(`Created ${created} scene note(s) from tracker`);
		}
	}

	private sleep(ms: number): Promise<void> {
		return new Promise((resolve) => window.setTimeout(resolve, ms));
	}

	/**
	 * Get headers for API requests, including Authorization header if API key is set.
	 * @returns Headers object for requestUrl
	 */
	getApiHeaders(): Record<string, string> {
		const headers: Record<string, string> = {
			'Content-Type': 'application/json'
		};
		
		const apiKey = this.getApiKey();
		if (apiKey) {
			headers['Authorization'] = `Bearer ${apiKey}`;
		}
		
		return headers;
	}

	async registerScene(params: {
		threadId: string;
		userId: string;
		scenePath: string;
		characters: string[];
		participants: number;
		guildId?: string | null;
		isActive?: boolean;
	}): Promise<RequestUrlResponse> {
		const characters = sortNamesAlphabetically(params.characters);
		const body: Record<string, unknown> = {
			thread_id: params.threadId,
			user_id: params.userId,
			scene_path: params.scenePath,
			characters,
			participants: params.participants,
			is_active: params.isActive !== false,
		};
		if (params.guildId) {
			body.guild_id = params.guildId;
		}

		return await requestUrl({
			url: `${this.getBotApiUrl()}/api/v1/scenes/create`,
			method: 'POST',
			headers: this.getApiHeaders(),
			body: JSON.stringify(body),
			throw: false,
		});
	}

	/** @deprecated Use registerScene — kept as alias for internal callers migrating off threads/track-only flows. */
	async trackThread(params: {
		threadId: string;
		userId: string;
		museName: string;
		participants: number;
		scenePath?: string;
		guildId?: string | null;
		characters?: string[];
	}): Promise<RequestUrlResponse> {
		if (!params.scenePath) {
			const body: Record<string, unknown> = {
				thread_id: params.threadId,
				user_id: params.userId,
				muse_name: params.museName,
				participants: params.participants,
			};
			if (params.guildId) body.guild_id = params.guildId;
			return await requestUrl({
				url: `${this.getBotApiUrl()}/api/v1/threads/track`,
				method: 'POST',
				headers: this.getApiHeaders(),
				body: JSON.stringify(body),
				throw: false,
			});
		}

		return this.registerScene({
			threadId: params.threadId,
			userId: params.userId,
			scenePath: params.scenePath,
			characters: params.characters?.length ? params.characters : [params.museName],
			participants: params.participants,
			guildId: params.guildId,
		});
	}

	getFrontmatter(cache: CachedMetadata | null): FrontmatterData | null {
		return cache?.frontmatter ?? null;
	}

	private formatFrontmatterYaml(frontmatter: Record<string, FrontmatterValue>): string {
		const lines = ['---'];
		for (const key of Object.keys(frontmatter)) {
			const value = frontmatter[key];
			if (value === undefined) {
				continue;
			}
			if (Array.isArray(value)) {
				lines.push(`${String(key)}:`);
				for (const item of value) {
					const itemText = String(item);
					lines.push(`  - ${yamlNeedsQuotes(itemText) ? JSON.stringify(itemText) : itemText}`);
				}
			} else if (typeof value === 'string') {
				lines.push(`${String(key)}: ${yamlNeedsQuotes(value) ? JSON.stringify(value) : value}`);
			} else {
				lines.push(`${String(key)}: ${value}`);
			}
		}
		lines.push('---');
		lines.push('');
		return lines.join('\n');
	}

	/**
	 * Handle API response errors, especially authentication errors.
	 * @returns true if the error was handled (caller should stop), false otherwise
	 */
	handleApiError(response: RequestUrlResponse, _context: string): boolean {
		if (response.status === 401) {
			new Notice('API authentication failed. Please check your API key in settings.');
			return true;
		}
		return false;
	}

	/**
	 * Get user ID from API key (cached or fetched fresh).
	 * @returns User ID string, or null if not available
	 */
	async getUserIdFromApiKey(): Promise<string | null> {
		// If we have a cached user ID and API key is set, use it
		if (this.settings.cachedUserId && this.getApiKey()) {
			return this.settings.cachedUserId;
		}

		if (!this.getApiKey()) {
			return null;
		}
		
		// Fetch user ID from API
		try {
			const url = `${this.getBotApiUrl()}/api/v1/auth/me`;
			const response = await requestUrl({
				url: url,
				method: 'GET',
				headers: this.getApiHeaders()
			});
			
			if (response.status === 200) {
				const data = parseJson<AuthMeResponse>(response.text);
				const userId = data.user_id;
				if (userId) {
					// Cache the user ID
					this.settings.cachedUserId = String(userId);
					// Also update deprecated fields for backward compatibility
					this.settings.ownerId = String(userId);
					this.settings.userIds = '';
					await this.saveSettings();
					return this.settings.cachedUserId;
				}
			} else {
				this.handleApiError(response, 'getUserIdFromApiKey');
			}
		} catch {
			/* user ID comes from the API key; failure is shown when sending/polling */
		}
		
		return null;
	}

	/**
	 * Collect all configured user IDs (now just from API key).
	 * @returns Array of user ID numbers
	 */
	async getAllUserIds(): Promise<string[]> {
		const userId = await this.getUserIdFromApiKey();
		if (userId) {
			return [userId];
		}
		// Fallback to old settings for backward compatibility
		const userIdSet = new Set<string>();
		if (this.settings.ownerId) {
			const ownerIds = this.settings.ownerId.split(',').map(id => id.trim()).filter(id => id.length > 0);
			ownerIds.forEach(id => userIdSet.add(id));
		}
		if (this.settings.userIds) {
			const additionalIds = this.settings.userIds.split(',').map(id => id.trim()).filter(id => id.length > 0);
			additionalIds.forEach(id => userIdSet.add(id));
		}
		return Array.from(userIdSet);
	}

	/**
	 * Get the primary user ID (from API key).
	 * @returns Primary user ID as string, or null if not configured
	 */
	async getPrimaryUserId(): Promise<string | null> {
		return await this.getUserIdFromApiKey();
	}

	/**
	 * Fetch muse list for user IDs. Uses in-memory cache when available unless forceRefresh.
	 * backgroundRefresh: return cache immediately and syncMuses() in the background.
	 */
	async getMusesForUserIds(
		userIds: string[],
		opts?: { forceRefresh?: boolean; backgroundRefresh?: boolean }
	): Promise<MuseInfo[]> {
		const primaryId = userIds[0];
		const cached = primaryId ? this.museCache.get(primaryId) : undefined;
		if (!opts?.forceRefresh && cached && cached.length > 0) {
			if (opts?.backgroundRefresh) {
				void this.syncMuses();
			}
			return cached;
		}
		return this.fetchMusesListFromApi(userIds);
	}

	findMuseMatch(muses: MuseInfo[], selectedMuse: string): MuseInfo | undefined {
		const selected = selectedMuse.trim();
		if (!selected) {
			return undefined;
		}
		const labels = displayLabelsForMuses(muses);
		const selectedLower = selected.toLowerCase();
		const labelHits = muses.filter((_, index) => labels[index].toLowerCase() === selectedLower);
		if (labelHits.length === 1) {
			return labelHits[0];
		}
		const exactNameHits = muses.filter((muse) => museNamesEqual(muse.name, selected));
		if (exactNameHits.length === 1) {
			return exactNameHits[0];
		}
		if (exactNameHits.length > 1) {
			return exactNameHits[0];
		}
		const paren = selected.match(/^(.*) \((.*)\)\s*$/);
		if (paren) {
			const baseName = paren[1].trim();
			const tagPart = paren[2].trim().toLowerCase();
			const named = muses.filter((muse) => museNamesEqual(muse.name, baseName));
			const tagHit = named.find((muse) => {
				const pretty = formatMuseTagsLabel(muse.tags || '').toLowerCase();
				const raw = (muse.tags || '').trim().toLowerCase();
				return pretty === tagPart || raw === tagPart;
			});
			if (tagHit) {
				return tagHit;
			}
		}
		return undefined;
	}

	findMuseMatchesByName(muses: MuseInfo[], selectedMuse: string): MuseInfo[] {
		return muses.filter((muse) => museNamesEqual(muse.name, selectedMuse));
	}

	async suggestMuse(muses: MuseInfo[], title = 'Select a muse'): Promise<MuseInfo | null> {
		if (muses.length === 0) {
			return null;
		}
		if (muses.length === 1) {
			return muses[0];
		}
		const labels = displayLabelsForMuses(muses);
		const selectedIndex = await this.showSuggester(labels, labels, title);
		if (selectedIndex === null || selectedIndex < 0) {
			return null;
		}
		return muses[selectedIndex];
	}

	async resolveMuseForPost(muses: MuseInfo[], selectedMuse: string): Promise<{ muse?: MuseInfo; cancelled: boolean }> {
		const selected = selectedMuse.trim();
		if (!selected) {
			return { cancelled: false };
		}
		const labels = displayLabelsForMuses(muses);
		const selectedLower = selected.toLowerCase();
		const labelHits = muses.filter((_, index) => labels[index].toLowerCase() === selectedLower);
		if (labelHits.length === 1) {
			return { muse: labelHits[0], cancelled: false };
		}
		const nameHits = this.findMuseMatchesByName(muses, selected);
		if (nameHits.length > 1) {
			const picked = await this.suggestMuse(nameHits, `Select which "${nameHits[0].name}"`);
			if (!picked) {
				return { cancelled: true };
			}
			return { muse: picked, cancelled: false };
		}
		if (nameHits.length === 1) {
			return { muse: nameHits[0], cancelled: false };
		}
		if (labelHits.length > 1) {
			const picked = await this.suggestMuse(labelHits, 'Select a muse');
			if (!picked) {
				return { cancelled: true };
			}
			return { muse: picked, cancelled: false };
		}
		return { muse: this.findMuseMatch(muses, selected), cancelled: false };
	}

	async resolveMuseWrappers(
		threadId: string,
		userId: string,
		muse: MuseInfo,
		museName: string
	): Promise<{ header: string; footer: string }> {
		const params = new URLSearchParams({
			thread_id: threadId,
			user_id: userId,
		});
		if (muse.muse_id) {
			params.set('muse_id', muse.muse_id);
		}
		if (museName) {
			params.set('muse_name', museName);
		}
		try {
			const response = await requestUrl({
				url: `${this.getBotApiUrl()}/api/v1/muses/wrappers/resolve?${params.toString()}`,
				method: 'GET',
				headers: this.getApiHeaders(),
				throw: false,
			});
			if (response.status !== 200) {
				return { header: '', footer: '' };
			}
			const data = parseJson<MuseWrappersResolveResponse>(response.text);
			return {
				header: (data.header ?? '').trim(),
				footer: (data.footer ?? '').trim(),
			};
		} catch {
			return { header: '', footer: '' };
		}
	}

	async fetchMusesListFromApi(userIds: string[]): Promise<MuseInfo[]> {
		if (!this.getApiKey() || userIds.length === 0) {
			return [];
		}
		const queryParam = `user_ids=${userIds.join(',')}`;
		const url = `${this.getBotApiUrl()}/api/v1/muses/list?${queryParam}`;
		const response = await requestUrl({
			url: url,
			method: 'GET',
			headers: this.getApiHeaders()
		});
		if (response.status !== 200) {
			this.handleApiError(response, 'fetchMusesListFromApi');
			return [];
		}
		const data = parseJson<MusesListResponse>(response.text);
		const muses: MuseInfo[] = sortMusesAlphabetically(data.muses || []);
		for (const userId of userIds) {
			this.museCache.set(String(userId), muses);
		}
		return muses;
	}

	async syncMuses(): Promise<void> {
		/**Sync muse names from bot API for all configured user IDs.*/
		if (!this.getApiKey()) {
			return;
		}

		try {
			const userIds = await this.getAllUserIds();
			if (userIds.length === 0) {
				return;
			}

			await this.fetchMusesListFromApi(userIds);
		} catch {
			/* muse cache stays stale until the next successful sync */
		}
	}

	async pollNewTrackedThreads(): Promise<void> {
		if (!this.settings.autoCreateFromTracker || !this.getApiKey()) {
			return;
		}
		const userId = await this.getPrimaryUserId();
		if (!userId) {
			return;
		}
		try {
			const trackedUrl = `${this.getBotApiUrl()}/api/v1/threads/tracked?user_id=${userId}`;
			const trackedResponse = await this.enqueuePollGet(() => requestUrl({
				url: trackedUrl,
				method: 'GET',
				headers: this.getApiHeaders(),
				throw: false,
			}));
			if (trackedResponse.status !== 200) {
				return;
			}
			const trackedData = parseJson<TrackedThreadsResponse>(trackedResponse.text);
			const threads = Array.isArray(trackedData.threads) ? trackedData.threads : [];
			const createdCount = await this.importUnfiledTrackedThreads(threads, userId, { mode: 'new' });
			if (createdCount > 0) {
				new Notice(`Created ${createdCount} scene note(s) from tracker`);
			}
		} catch {
			/* next import tick retries */
		}
	}

	async checkAllThreads(opts?: { force?: boolean }) {
		if (!this.getApiKey()) {
			return;
		}
		if (!this.settings.enabled && !this.settings.autoCreateFromTracker) {
			return;
		}

		const run = this.checkAllThreadsViaBotApi(opts);
		this.pollRunPromise = run;
		try {
			await run;
		} finally {
			if (this.pollRunPromise === run) {
				this.pollRunPromise = null;
			}
		}
	}

	async checkAllThreadsViaBotApi(opts?: { force?: boolean }): Promise<void> {
		/**Poll tracked thread paths from the API, then active vault scenes not in the tracker map.*/
		if (!this.getApiKey()) {
			return;
		}

		const generation = this.pollGeneration;
		this.isPollRunning = true;

		try {
			// Get primary user ID for linked scenes query
			const primaryUserIdStr = await this.getPrimaryUserId();
			if (!primaryUserIdStr) {
				return;
			}
			const primaryUserId = parseInt(primaryUserIdStr);
			if (isNaN(primaryUserId)) {
				return;
			}

			// Get all Discord-side tracked threads from the current API.
			const trackedUrl = `${this.getBotApiUrl()}/api/v1/threads/tracked?user_id=${primaryUserId}`;
			const trackedResponse = await this.enqueuePollGet(() => requestUrl({
				url: trackedUrl,
				method: 'GET',
				headers: this.getApiHeaders(),
				throw: false
			}));

			if (trackedResponse.status !== 200) {
				this.handleApiError(trackedResponse, 'checkAllThreadsViaBotApi');
				return;
			}

			let trackedThreads: TrackedThread[] = [];
			try {
				const trackedData = parseJson<TrackedThreadsResponse>(trackedResponse.text);
				trackedThreads = Array.isArray(trackedData.threads) ? trackedData.threads : [];
			} catch {
				return;
			}
			if (this.settings.autoCreateFromTracker) {
				const createdCount = await this.importUnfiledTrackedThreads(
					trackedThreads,
					primaryUserIdStr,
					{ mode: 'new' }
				);
				if (createdCount > 0) {
					new Notice(`Created ${createdCount} scene note(s) from tracker`);
				}
			}
			const scenePathMap = this.buildScenePathMap(trackedThreads);
			const queriedPaths = new Set<string>();
			let updatedCount = 0;

			if (this.settings.trackSceneDate) {
				const filledDates = await this.fillBlankSceneDatesFromTracker(trackedThreads);
				updatedCount += filledDates;
			}

			// Phase 1 (API-first): one scene at a time so Send as Muse can jump the queue sooner.
			for (const [scenePath, threadInfo] of scenePathMap) {
				if (generation !== this.pollGeneration) {
					break;
				}
				try {
					if (this.recentlyCreatedFiles.has(scenePath)) {
						continue;
					}

					const abstract = this.app.vault.getAbstractFileByPath(scenePath);
					if (!(abstract instanceof TFile) || abstract.extension !== 'md') {
						continue;
					}

					const file = abstract;
					const cache = this.app.metadataCache.getFileCache(file);
					const frontmatter = this.getFrontmatter(cache);
					if (!frontmatter || !this.isSceneMarkedActive(frontmatter)) {
						continue;
					}

					if (this.getCharacterNames(frontmatter).length === 0) {
						continue;
					}

					queriedPaths.add(file.path);
					const dateFilled = await this.applySceneDateFrontmatter(
						file,
						frontmatter,
						this.trackedSceneDate(threadInfo),
					);
					const updated = await this.queryTrackedSceneByThreadId(
						file,
						threadInfo.thread_id,
						primaryUserIdStr,
						'checkAllThreadsViaBotApi',
						opts
					);
					if (updated || dateFilled) {
						updatedCount++;
					}
					if (generation !== this.pollGeneration) {
						break;
					}
					await this.sleep(POLL_SCENE_DELAY_MS);
				} catch {
					/* continue remaining tracked scenes */
				}
			}

			// Phase 1b: vault notes linked by Discord URL even when the API has no vault path.
			if (generation === this.pollGeneration) {
				const existingByThread = this.getExistingSceneLinksByThreadId();
				for (const thread of trackedThreads) {
					if (generation !== this.pollGeneration) {
						break;
					}
					const threadId = String(thread.thread_id || '').trim();
					const file = existingByThread.get(threadId);
					if (!file || queriedPaths.has(file.path) || this.recentlyCreatedFiles.has(file.path)) {
						continue;
					}
					try {
						const cache = this.app.metadataCache.getFileCache(file);
						const frontmatter = this.getFrontmatter(cache);
						if (!frontmatter || !this.isSceneMarkedActive(frontmatter)) {
							continue;
						}
						if (this.getCharacterNames(frontmatter).length === 0) {
							continue;
						}
						queriedPaths.add(file.path);
						const dateFilled = await this.applySceneDateFrontmatter(
							file,
							frontmatter,
							this.trackedSceneDate(thread),
						);
						const updated = await this.queryTrackedSceneByThreadId(
							file,
							threadId,
							primaryUserIdStr,
							'checkAllThreadsViaBotApi',
							opts
						);
						if (updated || dateFilled) {
							updatedCount++;
						}
						if (generation !== this.pollGeneration) {
							break;
						}
						await this.sleep(POLL_SCENE_DELAY_MS);
					} catch {
						/* continue remaining linked scenes */
					}
				}
			}

			// Phase 2 (orphan fallback): active vault scenes with Link not already queried.
			if (generation === this.pollGeneration) {
				for (const file of this.getActiveSceneFiles()) {
					if (generation !== this.pollGeneration) {
						break;
					}
					try {
						if (queriedPaths.has(file.path) || scenePathMap.has(file.path)) {
							continue;
						}

						if (this.recentlyCreatedFiles.has(file.path)) {
							continue;
						}

						const cache = this.app.metadataCache.getFileCache(file);
						const frontmatter = this.getFrontmatter(cache);
						if (!frontmatter) {
							continue;
						}

						const link = frontmatter['Link'];
						if (typeof link !== 'string') {
							continue;
						}

						if (this.getCharacterNames(frontmatter).length === 0) {
							continue;
						}

						if (!this.extractThreadIdFromUrl(link)) {
							continue;
						}

						const updated = await this.querySceneState(file, opts);
						if (updated) {
							updatedCount++;
						}
						if (generation !== this.pollGeneration) {
							break;
						}
						await this.sleep(POLL_SCENE_DELAY_MS);
					} catch {
						/* continue remaining vault scenes */
					}
				}
			}

			if (updatedCount > 0) {
				new Notice(`Updated ${updatedCount} scene file(s)`);
			}
		} catch {
			/* poll cycle failed; next interval retries */
		} finally {
			if (generation === this.pollGeneration) {
				this.isPollRunning = false;
			}
		}
	}

	buildScenePathMap(trackedThreads: TrackedThread[]): Map<string, TrackedThread> {
		const scenePathMap = new Map<string, TrackedThread>();
		for (const thread of trackedThreads) {
			if (isVaultScenePath(thread.scene_path)) {
				scenePathMap.set(thread.scene_path.trim(), thread);
			}
			for (const scenePath of thread.scene_paths || []) {
				if (isVaultScenePath(scenePath)) {
					scenePathMap.set(scenePath.trim(), thread);
				}
			}
		}
		return scenePathMap;
	}

	async fillBlankSceneDatesNow(): Promise<void> {
		if (!this.settings.trackSceneDate) {
			new Notice('Track scene date property is off in settings.');
			return;
		}
		if (!this.getApiKey()) {
			new Notice('API key must be configured in settings.');
			return;
		}
		const userId = await this.getPrimaryUserId();
		if (!userId) {
			new Notice('Failed to get user ID from API key. Please check your API key.');
			return;
		}
		try {
			const trackedUrl = `${this.getBotApiUrl()}/api/v1/threads/tracked?user_id=${userId}`;
			const trackedResponse = await requestUrl({
				url: trackedUrl,
				method: 'GET',
				headers: this.getApiHeaders(),
				throw: false,
			});
			if (trackedResponse.status !== 200) {
				this.handleApiError(trackedResponse, 'fillBlankSceneDatesNow');
				new Notice('Failed to load tracked threads.');
				return;
			}
			const trackedData = parseJson<TrackedThreadsResponse>(trackedResponse.text);
			const threads = Array.isArray(trackedData.threads) ? trackedData.threads : [];
			const filled = await this.fillBlankSceneDatesFromTracker(threads);
			new Notice(
				filled > 0
					? `Filled Scene Date on ${filled} scene note(s).`
					: 'No blank Scene Dates could be filled (tracker has no date, or notes already have one).'
			);
		} catch (error) {
			console.error('fillBlankSceneDatesNow failed', error);
			new Notice('Failed to fill Scene Dates.');
		}
	}

	/** Fill blank ``Scene Date`` / ``Scene Date ISO`` on active vault notes linked to tracked threads. */
	async fillBlankSceneDatesFromTracker(trackedThreads: TrackedThread[]): Promise<number> {
		if (!this.settings.trackSceneDate) {
			return 0;
		}
		const byThread = new Map<string, TrackedThread>();
		for (const thread of trackedThreads) {
			const threadId = String(thread.thread_id || '').trim();
			if (!threadId) continue;
			byThread.set(threadId, thread);
		}

		let filled = 0;
		const filesByThread = this.getExistingSceneFilesByThreadId();
		const seenPaths = new Set<string>();
		for (const [threadId, thread] of byThread) {
			const dateVal = this.trackedSceneDate(thread);
			const files = filesByThread.get(threadId) || [];
			for (const file of files) {
				if (this.recentlyCreatedFiles.has(file.path) || seenPaths.has(file.path)) {
					continue;
				}
				seenPaths.add(file.path);
				const cache = this.app.metadataCache.getFileCache(file);
				const frontmatter = this.getFrontmatter(cache);
				if (!frontmatter || !this.isSceneMarkedActive(frontmatter)) {
					continue;
				}
				// Prefer tracker date; otherwise derive ISO from an existing freeform Scene Date.
				const source = dateVal || this.frontmatterSceneDate(frontmatter);
				if (!source) continue;
				if (await this.applySceneDateFrontmatter(file, frontmatter, source)) {
					filled += 1;
				}
			}
		}

		// Notes with Scene Date text but no tracker hit still get an ISO twin when parseable.
		for (const file of this.getActiveSceneFiles()) {
			if (seenPaths.has(file.path) || this.recentlyCreatedFiles.has(file.path)) {
				continue;
			}
			const cache = this.app.metadataCache.getFileCache(file);
			const frontmatter = this.getFrontmatter(cache);
			if (!frontmatter) continue;
			const existing = this.frontmatterSceneDate(frontmatter);
			if (!existing) continue;
			if (await this.applySceneDateFrontmatter(file, frontmatter, existing)) {
				filled += 1;
			}
		}
		return filled;
	}

	async queryTrackedSceneByThreadId(
		file: TFile,
		threadId: string | number,
		userId: string,
		errorContext: string,
		opts?: { force?: boolean }
	): Promise<boolean> {
		if (!opts?.force) {
			const now = Date.now();
			const cooldownUntil = this.sceneQueryCooldownUntil.get(file.path) ?? 0;
			if (now < cooldownUntil) {
				return false;
			}
			this.sceneQueryCooldownUntil.set(file.path, now + SCENE_QUERY_COOLDOWN_MS);
		}

		const cache = this.app.metadataCache.getFileCache(file);
		const frontmatter = this.getFrontmatter(cache);
		if (!cache || !frontmatter) {
			return false;
		}

		const characters = this.getSortedCharacterNames(frontmatter);
		if (characters.length === 0) {
			return false;
		}

		const charactersParam = characters.join(',');
		const participants = this.parseParticipantsFromFrontmatter(frontmatter);
		const forceQ = opts?.force ? '&force=1' : '';
		const museId = await this.resolveSceneMuseId(characters);
		const museQ = museId ? `&muse_id=${encodeURIComponent(museId)}` : '';
		// Prefer shared scene state when muse_id is known (unified whose-turn / DB-primary).
		if (museId) {
			const stateUrl = `${this.getBotApiUrl()}/api/v1/scenes/state?thread_id=${threadId}&user_id=${userId}&muse_id=${encodeURIComponent(museId)}`;
			const stateResponse = await this.enqueuePollGet(() => requestUrl({
				url: stateUrl,
				method: 'GET',
				headers: this.getApiHeaders(),
				throw: false
			}));
			if (stateResponse.status === 200) {
				const stateData = parseJson<{ tracked?: boolean; v2_readers?: boolean; state?: SceneState | null; scene?: SceneState | null }>(stateResponse.text);
				const shared = stateData.state ?? stateData.scene;
				if (stateData.tracked && shared) {
					const repliedValue = shared.replied ?? shared.is_from_character;
					const dbPrimary = !!(
						shared.v2_readers ||
						stateData.v2_readers ||
						shared.source === 'tracked_scenes_v2' ||
						Array.isArray(shared.roster)
					);
					if (repliedValue !== undefined && repliedValue !== null) {
						return await this.updateSceneFromState(file, cache, { ...shared, replied: repliedValue });
					}
					// Shared scene exists (incl. pending turn) — do not Discord-scan via /scenes/query.
					if (dbPrimary) {
						return true;
					}
				}
			}
		}
		const queryUrl = `${this.getBotApiUrl()}/api/v1/scenes/query?thread_id=${threadId}&characters=${encodeURIComponent(charactersParam)}&user_id=${userId}&participants=${participants}${museQ}${forceQ}`;

		const queryResponse = await this.enqueuePollGet(() => requestUrl({
			url: queryUrl,
			method: 'GET',
			headers: this.getApiHeaders(),
			throw: false
		}));

		if (queryResponse.status !== 200) {
			if (queryResponse.status === 401) {
				this.handleApiError(queryResponse, `${errorContext} - query scene`);
			}
			return false;
		}

		const queryData = parseJson<SceneQueryResponse>(queryResponse.text);
		if (!queryData.tracked || !queryData.state) {
			return false;
		}

		const state = queryData.state;
		const repliedValue = state.replied ?? state.is_from_character;
		if (repliedValue === undefined || repliedValue === null) {
			return false;
		}

		const normalizedState = { ...state, replied: repliedValue };
		return await this.updateSceneFromState(file, cache, normalizedState);
	}

	async querySceneState(file: TFile, opts?: { force?: boolean; skipMetadataSync?: boolean }): Promise<boolean> {
		/**Query the tracker API for a specific scene's state and update frontmatter.*/
		if (this.sceneCreationInProgress) {
			return false;
		}

		if (!opts?.force) {
			const now = Date.now();
			const cooldownUntil = this.sceneQueryCooldownUntil.get(file.path) ?? 0;
			if (now < cooldownUntil) {
				return false;
			}
			this.sceneQueryCooldownUntil.set(file.path, now + SCENE_QUERY_COOLDOWN_MS);
		}

		// Skip checking if this file was recently created by the plugin
		if (this.recentlyCreatedFiles.has(file.path)) {
			return false;
		}

		const cache = this.app.metadataCache.getFileCache(file);
		const frontmatter = this.getFrontmatter(cache);
		if (!cache || !frontmatter) {
			return false;
		}

		if (!this.isSceneMarkedActive(frontmatter)) {
			return false;
		}

		const link = frontmatter['Link'];
		if (typeof link !== 'string') {
			return false;
		}

		const characters = this.getSortedCharacterNames(frontmatter);
		if (characters.length === 0) {
			return false;
		}

		const threadId = this.extractThreadIdFromUrl(link);
		if (!threadId) {
			return false;
		}

		if (this.settings.obsidianSourceOfTruth && !opts?.skipMetadataSync) {
			await this.syncSceneMetadataToApi(file, { frontmatter });
		}

		try {
			const charactersParam = characters.join(',');
			// Use primary user ID for query
			const primaryUserId = await this.getPrimaryUserId();
			if (!primaryUserId) {
				return false;
			}
			const forceQ = opts?.force ? '&force=1' : '';
			const museId = await this.resolveSceneMuseId(characters);
			const museQ = museId ? `&muse_id=${encodeURIComponent(museId)}` : '';
			if (museId) {
				const stateUrl = `${this.getBotApiUrl()}/api/v1/scenes/state?thread_id=${threadId}&user_id=${primaryUserId}&muse_id=${encodeURIComponent(museId)}`;
				const stateResponse = await this.enqueuePollGet(() => requestUrl({
					url: stateUrl,
					method: 'GET',
					headers: this.getApiHeaders(),
					throw: false
				}));
				if (stateResponse.status === 200) {
					const stateData = parseJson<{ tracked?: boolean; v2_readers?: boolean; state?: SceneState | null; scene?: SceneState | null }>(stateResponse.text);
					const shared = stateData.state ?? stateData.scene;
					if (stateData.tracked && shared) {
						const repliedValue = shared.replied ?? shared.is_from_character;
						const dbPrimary = !!(
							shared.v2_readers ||
							stateData.v2_readers ||
							shared.source === 'tracked_scenes_v2' ||
							Array.isArray(shared.roster)
						);
						if (repliedValue !== undefined && repliedValue !== null) {
							return await this.updateSceneFromState(file, cache, { ...shared, replied: repliedValue });
						}
						// Shared scene exists (incl. pending turn) — do not Discord-scan via /scenes/query.
						if (dbPrimary) {
							return true;
						}
					}
				}
			}
			const url = `${this.getBotApiUrl()}/api/v1/scenes/query?thread_id=${threadId}&characters=${encodeURIComponent(charactersParam)}&user_id=${primaryUserId}&participants=${this.parseParticipantsFromFrontmatter(frontmatter)}${museQ}${forceQ}`;

			const response = await this.enqueuePollGet(() => requestUrl({
				url: url,
				method: 'GET',
				headers: this.getApiHeaders(),
				throw: false
			}));

			if (response.status !== 200) {
				this.handleApiError(response, `querySceneState for ${file.path}`);
				return false;
			}

			const data = parseJson<SceneQueryResponse>(response.text);

			if ((!data.tracked || !data.state) && this.settings.obsidianSourceOfTruth && !opts?.skipMetadataSync) {
				await this.syncSceneMetadataToApi(file, { frontmatter });
				const retryResponse = await this.enqueuePollGet(() => requestUrl({
					url: url,
					method: 'GET',
					headers: this.getApiHeaders(),
					throw: false,
				}));
				if (retryResponse.status === 200) {
					const retryData = parseJson<SceneQueryResponse>(retryResponse.text);
					if (retryData.tracked && retryData.state) {
						const retryReplied = retryData.state.replied ?? retryData.state.is_from_character;
						if (retryReplied !== undefined && retryReplied !== null) {
							return await this.updateSceneFromState(file, cache, { ...retryData.state, replied: retryReplied });
						}
					}
				}
			}
			
			// If scene is not tracked, don't update anything
			if (!data.tracked || !data.state) {
				return false;
			}

			const state = data.state;
			// API may return 'replied' and/or 'is_from_character' (same meaning)
			const repliedValue = state.replied ?? state.is_from_character;

			if (repliedValue === undefined || repliedValue === null) {
				return false;
			}
			// Normalize state so updateSceneFromState sees a single field
			const normalizedState = { ...state, replied: repliedValue };
			return await this.updateSceneFromState(file, cache, normalizedState);
		} catch {
			return false;
		}
	}

	async updateSceneFromState(file: TFile, cache: CachedMetadata, state: SceneState): Promise<boolean> {
		/**Update scene frontmatter from API state data.*/
		let updated = false;
		const frontmatter = this.getFrontmatter(cache);
		if (!frontmatter) {
			return false;
		}

		// Use replied or is_from_character (API may send either)
		const repliedRaw = state.replied ?? state.is_from_character;
		if (repliedRaw === undefined || repliedRaw === null) {
			return false;
		}

		// Legacy guard for uninitialized in-memory state without thread_tracker anchors.
		// thread_tracker responses include DB anchors or source=thread_tracker — trust those.
		const fromThreadTracker = state.source === 'thread_tracker';
		if (
			!fromThreadTracker &&
			state.timestamp === null &&
			state.your_last_post === null &&
			(state.posted_since_count ?? 0) === 0
		) {
			return false;
		}

		// Update Replied? field - normalize boolean values for comparison
		const currentRepliedRaw = frontmatter['Replied?'];
		// Handle both boolean and string values
		const currentReplied = currentRepliedRaw === true || currentRepliedRaw === 'true' || currentRepliedRaw === 'True';
		// true = you've replied (no need to reply), false = need to reply
		const shouldBeReplied = repliedRaw === true || repliedRaw === 'true';

		if (currentReplied !== shouldBeReplied) {
			await this.updateFrontmatter(file, 'Replied?', shouldBeReplied);
			updated = true;
		}



		// Do NOT overwrite Participants from API/thread state. The plugin uses thread tracker
		// for reply state only; Participants is always user-editable in frontmatter so the user
		// can set it regardless of whether the scene is linked to a tracked thread.

		return updated;
	}


	async handleSceneFileChange(file: TFile): Promise<void> {
		/**Handle scene file creation/modification - debounced so autosave does not flood the API.*/
		if (this.sceneCreationInProgress) {
			return;
		}

		if (!file.path.startsWith(this.settings.scenesFolder + '/')) {
			return;
		}

		if (!this.getApiKey() || !this.settings.enabled) {
			return;
		}

		if (this.recentlyCreatedFiles.has(file.path)) {
			return;
		}

		const existing = this.sceneChangeDebounceTimers.get(file.path);
		if (existing !== undefined) {
			window.clearTimeout(existing);
		}

		const debounceMs = this.settings.obsidianSourceOfTruth
			? SCENE_METADATA_DEBOUNCE_MS
			: SCENE_CHANGE_DEBOUNCE_MS;

		const timerId = window.setTimeout(() => {
			this.sceneChangeDebounceTimers.delete(file.path);
			void this.processSceneFileChange(file);
		}, debounceMs);
		this.sceneChangeDebounceTimers.set(file.path, timerId);
	}

	private async processSceneFileChange(file: TFile): Promise<void> {
		const cache = this.app.metadataCache.getFileCache(file);
		const frontmatter = this.getFrontmatter(cache);
		if (!frontmatter) {
			return;
		}

		await this.syncSceneActiveStatusToApi(file, cache);

		if (!this.isSceneMarkedActive(frontmatter)) {
			this.clearSceneSyncCaches(file.path);
			return;
		}

		const prevFingerprint = this.sceneMetadataSyncCache.get(file.path);
		await this.syncSceneMetadataToApi(file, cache);
		const metadataPushed = this.sceneMetadataSyncCache.get(file.path) !== prevFingerprint
			&& this.sceneMetadataSyncCache.has(file.path);

		// Metadata push already hit the bot; skip an immediate query (reduces Discord API load).
		if (metadataPushed) {
			return;
		}

		const now = Date.now();
		const cooldownUntil = this.sceneQueryCooldownUntil.get(file.path) ?? 0;
		if (now < cooldownUntil) {
			return;
		}
		this.sceneQueryCooldownUntil.set(file.path, now + SCENE_QUERY_COOLDOWN_MS);

		try {
			await this.querySceneState(file, { skipMetadataSync: true });
		} catch {
			/* scene query is best-effort after a local edit */
		}
	}

	/**
	 * Sync the scene's "Is Active?" frontmatter to the MultiMuse API.
	 * When unchecked, the bot sets is_active=0 so the scene is removed from the tracker.
	 *
	 * IMPORTANT: The bot/database is the source of truth for is_active. Obsidian should only
	 * push changes when the user actually toggles "Is Active?" in the note. To avoid
	 * resurrecting scenes that were ended from StageHand or `/scene end`, this method
	 * compares the current frontmatter value against a cached last-seen value and only
	 * calls the API when it has changed.
	 */
	async syncSceneActiveStatusToApi(file: TFile, cache: { frontmatter?: Record<string, unknown> }): Promise<void> {
		const link = cache.frontmatter?.['Link'];
		if (!link) return; // No Link = not a tracked scene

		const primaryUserId = await this.getPrimaryUserId();
		if (!primaryUserId) return;

		if (typeof link !== 'string') return;

		const threadId = this.extractThreadIdFromUrl(link);
		const raw = cache.frontmatter?.['Is Active?'];
		const isActive = raw !== false && raw !== 'false';

		// Only sync when the value has actually changed in this Obsidian session.
		// - First time we see a file, record the value but do NOT push to the API.
		// - Subsequent changes (true -> false, false -> true) are treated as user intent.
		const prev = this.sceneActiveCache.get(file.path);
		if (prev === undefined) {
			this.sceneActiveCache.set(file.path, isActive);
			// Do not call the API on first sight of a file; this avoids overwriting
			// scenes that were ended or deactivated from StageHand while Obsidian was closed.
			return;
		}
		if (prev === isActive) {
			// No change in "Is Active?" — nothing to sync.
			return;
		}

		try {
			const body: Record<string, unknown> = {
				scene_path: file.path,
				user_id: primaryUserId,
				is_active: isActive
			};
			if (threadId) body.thread_id = threadId;

			const response = await requestUrl({
				url: `${this.getBotApiUrl()}/api/v1/scenes/update-active`,
				method: 'POST',
				headers: { ...this.getApiHeaders(), 'Content-Type': 'application/json' },
				body: JSON.stringify(body)
			});
			if (response.status === 200) {
				this.sceneActiveCache.set(file.path, isActive);
				if (!isActive) {
					this.clearSceneSyncCaches(file.path);
				}
			}
		} catch {
			/* Is Active? sync is best-effort */
		}
	}

	/**
	 * Sync Characters and/or Participants frontmatter to MultiMuse.
	 * When obsidianSourceOfTruth is on, pushes both via scenes/create (keyed by Link thread id).
	 * Otherwise only Participants changes are pushed (legacy behaviour).
	 */
	async syncSceneMetadataToApi(file: TFile, cache: { frontmatter?: Record<string, unknown> }): Promise<void> {
		const link = cache.frontmatter?.['Link'];
		if (!link || typeof link !== 'string') return;

		const frontmatter = cache.frontmatter;
		if (!frontmatter || !this.isSceneMarkedActive(frontmatter)) {
			return;
		}

		const primaryUserId = await this.getPrimaryUserId();
		if (!primaryUserId) return;
		const characters = this.getSortedCharacterNames(frontmatter);
		if (characters.length === 0) return;

		const participants = this.parseParticipantsFromFrontmatter(frontmatter);
		const fingerprint = metadataFingerprint(characters, participants);
		if (this.sceneMetadataSyncCache.get(file.path) === fingerprint) {
			return;
		}

		const threadId = this.extractThreadIdFromUrl(link);
		if (!threadId) return;

		const threadInfo = this.extractThreadInfoFromUrl(link);

		try {
			if (this.settings.obsidianSourceOfTruth) {
				const response = await this.registerScene({
					threadId,
					userId: primaryUserId,
					scenePath: file.path,
					characters,
					participants,
					guildId: threadInfo?.guildId ?? null,
					isActive: true,
				});
				if (response.status === 200) {
					this.sceneMetadataSyncCache.set(file.path, fingerprint);
				}
				return;
			}

			const body: Record<string, unknown> = {
				scene_path: file.path,
				user_id: primaryUserId,
				participants,
				thread_id: threadId,
			};

			const response = await requestUrl({
				url: `${this.getBotApiUrl()}/api/v1/scenes/update-participants`,
				method: 'POST',
				headers: { ...this.getApiHeaders(), 'Content-Type': 'application/json' },
				body: JSON.stringify(body),
				throw: false,
			});
			if (response.status === 200) {
				this.sceneMetadataSyncCache.set(file.path, fingerprint);
			}
		} catch {
			/* metadata sync is best-effort */
		}
	}

	getSceneFiles(): TFile[] {
		const folder = this.app.vault.getAbstractFileByPath(this.settings.scenesFolder);
		if (!folder) {
			return [];
		}

		const files: TFile[] = [];
		this.collectMarkdownFiles(folder, files);
		return files;
	}

	/** True when the scene should be polled/synced. Explicit Is Active? = false always skips API work. */
	isSceneMarkedActive(frontmatter: FrontmatterData): boolean {
		const raw = frontmatter['Is Active?'];
		return raw !== false && raw !== 'false';
	}

	private clearSceneSyncCaches(filePath: string): void {
		this.sceneMetadataSyncCache.delete(filePath);
		this.sceneQueryCooldownUntil.delete(filePath);
		const debounceTimer = this.sceneChangeDebounceTimers.get(filePath);
		if (debounceTimer !== undefined) {
			window.clearTimeout(debounceTimer);
			this.sceneChangeDebounceTimers.delete(filePath);
		}
	}

	/** Scene markdown files under the scenes folder with Is Active? true (or untracked when toggle is off). */
	getActiveSceneFiles(): TFile[] {
		const active: TFile[] = [];
		for (const file of this.getSceneFiles()) {
			const cache = this.app.metadataCache.getFileCache(file);
			const frontmatter = this.getFrontmatter(cache);
			if (!frontmatter || !this.isSceneMarkedActive(frontmatter)) {
				continue;
			}
			active.push(file);
		}
		return active;
	}

	/** Build a map of thread_id (from Link property) -> every scene note that links that Discord thread. */
	getExistingSceneFilesByThreadId(): Map<string, TFile[]> {
		const map = new Map<string, TFile[]>();
		for (const file of this.getSceneFiles()) {
			const cache = this.app.metadataCache.getFileCache(file);
			const frontmatter = this.getFrontmatter(cache);
			const link = frontmatter?.['Link'];
			if (!link || typeof link !== 'string') continue;
			const threadId = this.extractThreadIdFromUrl(link);
			if (!threadId) continue;
			const list = map.get(threadId) || [];
			list.push(file);
			map.set(threadId, list);
		}
		return map;
	}

	/** One note per thread, preferring an active note when a persistent hub has several. */
	getExistingSceneLinksByThreadId(): Map<string, TFile> {
		const map = new Map<string, TFile>();
		for (const [threadId, files] of this.getExistingSceneFilesByThreadId()) {
			const active = files.filter((file) => {
				const cache = this.app.metadataCache.getFileCache(file);
				const frontmatter = this.getFrontmatter(cache);
				return !!(frontmatter && this.isSceneMarkedActive(frontmatter));
			});
			map.set(threadId, active[active.length - 1] || files[files.length - 1]);
		}
		return map;
	}

	noteMatchesSceneTitle(file: TFile, title: string): boolean {
		return noteBasenameMatchesSceneTitle(file.basename, title);
	}

	threadHasNoteForTitle(files: TFile[], title: string): boolean {
		return files.some((file) => this.noteMatchesSceneTitle(file, title));
	}

	async deactivatePriorSceneNotes(files: TFile[], keepTitle: string): Promise<void> {
		if (!this.settings.trackIsActive) {
			return;
		}
		for (const file of files) {
			if (this.noteMatchesSceneTitle(file, keepTitle)) {
				continue;
			}
			const cache = this.app.metadataCache.getFileCache(file);
			const frontmatter = this.getFrontmatter(cache);
			if (!frontmatter || !this.isSceneMarkedActive(frontmatter)) {
				continue;
			}
			await this.updateFrontmatter(file, 'Is Active?', false);
		}
	}

	markFileRecentlyCreated(filePath: string): void {
		this.recentlyCreatedFiles.add(filePath);
		window.setTimeout(() => {
			this.recentlyCreatedFiles.delete(filePath);
		}, 60000);
	}

	sceneRoleplayNames(): string[] {
		const names = new Set(this.getTopLevelSceneFolderNames());
		for (const folder of Object.values(this.settings.guildFolderMap || {})) {
			const top = String(folder || '').split('/').map((part) => part.trim()).filter(Boolean)[0];
			if (top) names.add(top);
		}
		return Array.from(names).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
	}

	listSceneSubfolders(roleplay: string): string[] {
		const root = this.app.vault.getAbstractFileByPath(`${this.settings.scenesFolder}/${roleplay}`);
		if (!(root instanceof TFolder)) return [];
		const out: string[] = [];
		const walk = (folder: TFolder, prefix: string) => {
			for (const child of folder.children) {
				if (!(child instanceof TFolder)) continue;
				const rel = prefix ? `${prefix}/${child.name}` : child.name;
				out.push(rel);
				walk(child, rel);
			}
		};
		walk(root, '');
		return out.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
	}

	roleplayForGuild(guildId: string): { roleplay: string; subfolder: string } | null {
		const mapped = vaultPath(this.settings.guildFolderMap[guildId] || '');
		if (mapped) {
			const parts = mapped.split('/').filter(Boolean);
			if (!parts.length) return null;
			return { roleplay: parts[0], subfolder: parts.slice(1).join('/') };
		}
		const name = (this.settings.guildNameCache[guildId] || '').trim();
		const hit = name ? this.matchExistingServerFolder(name) : null;
		if (!hit) return null;
		return { roleplay: hit, subfolder: '' };
	}

	getTopLevelSceneFolderNames(): string[] {
		const root = this.app.vault.getAbstractFileByPath(this.settings.scenesFolder);
		if (!(root instanceof TFolder)) {
			return [];
		}
		return root.children
			.filter((child): child is TFolder => child instanceof TFolder)
			.map((folder) => folder.name);
	}

	rememberGuildName(guildId: string, guildName?: string | null): boolean {
		const name = (guildName || '').trim();
		if (!guildId || !name) {
			return false;
		}
		if (this.settings.guildNameCache[guildId] !== name) {
			this.settings.guildNameCache[guildId] = name;
			return true;
		}
		return false;
	}

	matchExistingServerFolder(guildName: string): string | null {
		const folders = this.getTopLevelSceneFolderNames();
		const candidates = [guildName.trim(), guildName.split('|')[0].trim()].filter(Boolean);
		for (const candidate of candidates) {
			const hit = folders.find(
				(folder) => folder.localeCompare(candidate, undefined, { sensitivity: 'base' }) === 0
			);
			if (hit) {
				return hit;
			}
		}
		return null;
	}

	folderLayoutForGuild(guildId: string): SceneFolderLayout {
		const layout = this.settings.guildFolderLayout?.[guildId];
		if (layout && isSceneFolderLayout(layout)) {
			return layout;
		}
		// A live payload can carry a guild id that is not the settings key (precision
		// or a second id for the same server). Use the layout saved for that folder.
		const folder = (this.settings.guildFolderMap[guildId] || '').split('/')[0].trim().toLowerCase();
		if (!folder) {
			return 'flat';
		}
		for (const [otherId, otherFolder] of Object.entries(this.settings.guildFolderMap || {})) {
			const top = String(otherFolder || '').split('/')[0].trim().toLowerCase();
			if (top !== folder) {
				continue;
			}
			const otherLayout = this.settings.guildFolderLayout?.[otherId];
			if (otherLayout && isSceneFolderLayout(otherLayout)) {
				return otherLayout;
			}
		}
		return 'flat';
	}

	layoutForRoleplay(roleplay: string): SceneFolderLayout {
		const want = roleplay.trim().toLowerCase();
		if (!want) return 'flat';
		for (const [guildId, folder] of Object.entries(this.settings.guildFolderMap || {})) {
			const top = String(folder || '').split('/').map((part) => part.trim()).filter(Boolean)[0] || '';
			if (top.toLowerCase() === want) {
				return this.folderLayoutForGuild(guildId);
			}
		}
		return 'flat';
	}

	/** Relative folders under the server folder for this layout. Empty means the server folder itself. */
	organizationSegments(layout: SceneFolderLayout, characterName: string, when: Date = new Date()): string[] {
		if (layout === 'flat') return [];
		const month = `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, '0')}`;
		const character = characterFolderName(characterName);
		if (layout === 'month') return [month];
		if (layout === 'character') return character ? [character] : [];
		if (layout === 'month-character') return character ? [month, character] : [month];
		if (layout === 'character-month') return character ? [character, month] : [month];
		return [];
	}

	layoutFolderForRoleplay(roleplay: string, characterName: string): string {
		return this.organizationSegments(this.layoutForRoleplay(roleplay), characterName).join('/');
	}

	importFolderForThread(guildId: string, guildName: string | null | undefined, characterName: string): string {
		const root = this.resolveServerFolder(guildId, guildName);
		const segments = this.organizationSegments(this.folderLayoutForGuild(guildId), characterName);
		if (!segments.length) return root;
		return `${root}/${segments.join('/')}`;
	}

	primaryTrackedCharacter(thread: TrackedThread): string {
		const single = (thread.muse_name || '').trim();
		if (single && single.toLowerCase() !== 'unknown') return single;
		for (const name of thread.muse_names || []) {
			const trimmed = String(name || '').trim();
			if (trimmed && trimmed.toLowerCase() !== 'unknown') return trimmed;
		}
		return '';
	}

	resolveServerFolder(guildId: string, guildName?: string | null): string {
		const mapped = vaultPath(this.settings.guildFolderMap[guildId] || '');
		if (mapped) {
			return vaultPath(`${this.settings.scenesFolder}/${mapped}`);
		}

		const name = (guildName || this.settings.guildNameCache[guildId] || '').trim();
		const matched = name ? this.matchExistingServerFolder(name) : null;
		const folderName = matched
			|| sanitizeNoteTitle(name.split('|')[0] || name || `Server ${guildId.slice(-4)}`);
		this.settings.guildFolderMap[guildId] = folderName;
		return vaultPath(`${this.settings.scenesFolder}/${folderName}`);
	}

	async uniqueSceneFilePath(folderPath: string, title: string): Promise<string> {
		let candidate = `${folderPath}/${title}.md`;
		if (!this.app.vault.getAbstractFileByPath(candidate)) {
			return candidate;
		}
		let n = 2;
		while (this.app.vault.getAbstractFileByPath(`${folderPath}/${title} ${n}.md`)) {
			n += 1;
		}
		return `${folderPath}/${title} ${n}.md`;
	}

	trackedThreadCharacters(thread: TrackedThread): string[] {
		const fromList = (thread.muse_names || [])
			.map((name) => name.trim())
			.filter((name) => name.length > 0 && name.toLowerCase() !== 'unknown');
		if (fromList.length > 0) {
			return sortNamesAlphabetically([...new Set(fromList)]);
		}
		const single = (thread.muse_name || '').trim();
		if (single && single.toLowerCase() !== 'unknown') {
			return [single];
		}
		return [];
	}

	trackedThreadTitle(thread: TrackedThread): string {
		const fromScene = (thread.scene_name || '').trim();
		const fromThread = (thread.thread_name || '').trim();
		if (fromScene && !/^Thread \d+$/i.test(fromScene)) {
			return sanitizeNoteTitle(fromScene);
		}
		if (fromThread && !/^Thread \d+$/i.test(fromThread)) {
			return sanitizeNoteTitle(fromThread);
		}
		return 'Untitled scene';
	}

	/** True when StageHand sent a scene title that is not the Discord hub/thread name. */
	hasDistinctSceneName(thread: TrackedThread): boolean {
		const sceneRaw = (thread.scene_name || '').trim();
		if (!sceneRaw || /^Thread \d+$/i.test(sceneRaw)) {
			return false;
		}
		const scene = sanitizeNoteTitle(sceneRaw);
		if (!scene || scene === 'Untitled scene') {
			return false;
		}
		const discordRaw = (thread.thread_name || '').trim();
		if (!discordRaw || /^Thread \d+$/i.test(discordRaw)) {
			return true;
		}
		const discordName = sanitizeNoteTitle(discordRaw);
		if (!discordName || discordName === 'Untitled scene') {
			return true;
		}
		return scene !== discordName;
	}

	isLiveActiveScene(thread: TrackedThread): boolean {
		if (thread.archived === true) {
			return false;
		}
		if (thread.archived === false) {
			return true;
		}
		const scene = (thread.scene_name || '').trim();
		if (scene && !/^Thread \d+$/i.test(scene)) {
			return true;
		}
		const name = (thread.thread_name || '').trim();
		return !!name && !/^Thread \d+$/i.test(name);
	}

	async seedTrackerSeenSnapshot(): Promise<void> {
		if (this.settings.trackerImportSeeded) {
			return;
		}
		const userId = await this.getPrimaryUserId();
		if (!userId) {
			return;
		}
		try {
			const trackedUrl = `${this.getBotApiUrl()}/api/v1/threads/tracked?user_id=${userId}`;
			const trackedResponse = await requestUrl({
				url: trackedUrl,
				method: 'GET',
				headers: this.getApiHeaders(),
				throw: false,
			});
			if (trackedResponse.status !== 200) {
				return;
			}
			const trackedData = parseJson<TrackedThreadsResponse>(trackedResponse.text);
			const threads = Array.isArray(trackedData.threads) ? trackedData.threads : [];
			this.settings.trackerSeenThreadIds = [...new Set(
				threads
					.map((thread) => String(thread.thread_id || '').trim())
					.filter(Boolean)
			)];
			this.settings.trackerImportSeeded = true;
			for (const thread of threads) {
				const guildId = thread.guild_id != null ? String(thread.guild_id).trim() : '';
				if (isUsableGuildId(guildId)) {
					this.rememberGuildName(guildId, thread.guild_name);
				}
			}
			await this.saveSettings();
		} catch {
			/* first successful poll will snapshot instead */
		}
	}

	async onAutoCreateFromTrackerChanged(enabled: boolean): Promise<void> {
		this.settings.autoCreateFromTracker = enabled;
		await this.saveSettings();
		if (enabled) {
			await this.seedTrackerSeenSnapshot();
			this.resetTrackerLiveConnection();
			this.startPolling();
		} else {
			this.syncTrackerLiveConnection();
			if (!this.settings.enabled) {
				this.stopPolling();
			}
		}
	}

	async importUnfiledTrackedScenesNow(): Promise<void> {
		if (!this.getApiKey()) {
			new Notice('API key must be configured in settings.');
			return;
		}
		const primaryUserIdStr = await this.getPrimaryUserId();
		if (!primaryUserIdStr) {
			new Notice('Failed to get user ID from API key. Please check your API key in settings.');
			return;
		}
			new Notice('Importing unfiled active scenes…');
		try {
			const trackedUrl = `${this.getBotApiUrl()}/api/v1/threads/tracked?user_id=${primaryUserIdStr}&active_only=1`;
			const trackedResponse = await requestUrl({
				url: trackedUrl,
				method: 'GET',
				headers: this.getApiHeaders(),
				throw: false,
			});
			if (trackedResponse.status !== 200) {
				this.handleApiError(trackedResponse, 'importUnfiledTrackedScenesNow');
				new Notice('Failed to fetch tracked threads.');
				return;
			}
			const trackedData = parseJson<TrackedThreadsResponse>(trackedResponse.text);
			const createdCount = await this.importUnfiledTrackedThreads(
				trackedData.threads || [],
				primaryUserIdStr,
				{ mode: 'backfill' }
			);
			if (createdCount > 0) {
				new Notice(`Created ${createdCount} scene note(s) from tracker`);
			} else {
				new Notice('No unfiled active scenes to import.');
			}
		} catch (error) {
			new Notice(`Failed to import tracked scenes: ${getErrorMessage(error)}`);
		}
	}

	async importUnfiledTrackedThreads(
		trackedThreads: TrackedThread[],
		userId: string,
		opts: { mode: 'new' | 'backfill' | 'live' }
	): Promise<number> {
		const run = this.importChain.then(() => this.importUnfiledTrackedThreadsNow(trackedThreads, userId, opts));
		this.importChain = run.then(() => undefined, () => undefined);
		return run;
	}

	private async importUnfiledTrackedThreadsNow(
		trackedThreads: TrackedThread[],
		userId: string,
		opts: { mode: 'new' | 'backfill' | 'live' }
	): Promise<number> {
		const currentIds = [...new Set(
			trackedThreads
				.map((thread) => String(thread.thread_id || '').trim())
				.filter(Boolean)
		)];

		if (opts.mode === 'new') {
			if (!this.settings.trackerImportSeeded) {
				this.settings.trackerSeenThreadIds = currentIds;
				this.settings.trackerImportSeeded = true;
				await this.saveSettings();
				return 0;
			}
		}

		const seen = new Set(this.settings.trackerSeenThreadIds || []);
		const existingByThread = this.getExistingSceneFilesByThreadId();
		let createdCount = 0;
		let settingsDirty = false;
		const previousCreationLock = this.sceneCreationInProgress;
		this.sceneCreationInProgress = true;
		try {
			for (const thread of trackedThreads) {
				const threadId = String(thread.thread_id || '').trim();
				const guildId = thread.guild_id != null && String(thread.guild_id).trim() !== ''
					? String(thread.guild_id)
					: '';
				if (!threadId || !isUsableGuildId(guildId)) {
					continue;
				}
				if (this.rememberGuildName(guildId, thread.guild_name)) {
					settingsDirty = true;
				}
				if (thread.archived === true) {
					seen.add(threadId);
					settingsDirty = true;
					continue;
				}
				if (opts.mode === 'backfill' && !this.isLiveActiveScene(thread)) {
					continue;
				}

				const characters = this.trackedThreadCharacters(thread);
				if (characters.length === 0) {
					continue;
				}

				const title = this.trackedThreadTitle(thread);
				if (title === 'Untitled scene') {
					continue;
				}

				const registeredFile = [thread.scene_path, ...(thread.scene_paths || [])]
					.filter(isVaultScenePath)
					.map((path) => this.app.vault.getAbstractFileByPath(path.trim()))
					.find((file): file is TFile => file instanceof TFile);
				// A registered note already covers this thread. A new persistent-hub
				// title still gets its own note when the registered file is a different scene.
				if (
					registeredFile
					&& (this.noteMatchesSceneTitle(registeredFile, title) || !this.hasDistinctSceneName(thread))
				) {
					seen.add(threadId);
					continue;
				}

				const filesForThread = await this.notesLinkedToThread(
					threadId,
					title,
					existingByThread.get(threadId) || [],
				);
				if (this.threadHasNoteForTitle(filesForThread, title)) {
					seen.add(threadId);
					continue;
				}
				// Reused persistent hub: only file a second note when StageHand sent a
				// scene_name that is not the Discord thread title.
				if (filesForThread.length > 0 && !this.hasDistinctSceneName(thread)) {
					seen.add(threadId);
					continue;
				}
				// Snapshotted tracker history with no vault note stays unfiled unless the user
				// runs Import. A reused persistent hub (same thread, new scene_name) still files.
				if (
					opts.mode === 'new'
					&& seen.has(threadId)
					&& filesForThread.length === 0
					&& !this.hasDistinctSceneName(thread)
				) {
					continue;
				}

				const folderPath = this.importFolderForThread(
					guildId,
					thread.guild_name,
					this.primaryTrackedCharacter(thread)
				);
				const desiredPath = `${folderPath}/${title}.md`;
				const desiredFile = this.app.vault.getAbstractFileByPath(desiredPath);
				if (desiredFile instanceof TFile) {
					const desiredLink = await this.readSceneLink(desiredFile);
					const desiredThread = desiredLink ? this.extractThreadIdFromUrl(desiredLink) : null;
					// Same thread, or a note that does not have a Link yet: do not mint "Title 2".
					if (!desiredThread || desiredThread === threadId) {
						seen.add(threadId);
						continue;
					}
				}
				settingsDirty = true;
				await this.ensureFolderPathExists(folderPath);

				const filePath = await this.uniqueSceneFilePath(folderPath, title);
				const participantsRaw = typeof thread.participants === 'number'
					? thread.participants
					: parseInt(String(thread.participants || '2'), 10);
				const participants = !isNaN(participantsRaw) && participantsRaw >= 1
					? Math.min(participantsRaw, 99)
					: 2;

				const frontmatter: Record<string, FrontmatterValue> = {
					'Link': discordThreadUrl(guildId, threadId),
					'Characters': characters,
					'Participants': participants,
					'Replied?': false,
					'Created': new Date().toISOString().split('T')[0],
				};
				if (this.settings.trackRoleplay) {
					const roleplay = this.extractRoleplayFromPath(folderPath);
					if (roleplay) {
						frontmatter['Roleplay'] = roleplay;
					}
				}
				if (this.settings.trackIsActive) {
					frontmatter['Is Active?'] = true;
				}
				if (this.settings.trackSceneDate) {
					const sceneDate = this.trackedSceneDate(thread);
					if (sceneDate) {
						frontmatter[SCENE_DATE_KEY] = sceneDate;
						this.attachSceneDateIso(frontmatter, sceneDate);
					}
				}

				this.markFileRecentlyCreated(filePath);
				if (filesForThread.length > 0) {
					await this.deactivatePriorSceneNotes(filesForThread, title);
				}
				const createdFile = await this.app.vault.create(filePath, this.formatFrontmatterYaml(frontmatter));
				filesForThread.push(createdFile);
				existingByThread.set(threadId, filesForThread);
				seen.add(threadId);

				try {
					const registerResponse = await this.registerScene({
						threadId,
						userId,
						scenePath: createdFile.path,
						characters,
						participants,
						guildId,
						isActive: true,
					});
					if (registerResponse.status === 200) {
						this.sceneMetadataSyncCache.set(
							createdFile.path,
							metadataFingerprint(characters, participants)
						);
						if (this.settings.basePath) {
							try {
								await this.addSceneToBase(createdFile, frontmatter);
							} catch {
								/* markdown tracker table update is optional */
							}
						}
					} else {
						this.handleApiError(registerResponse, 'importUnfiledTrackedThreads - register');
					}
				} catch {
					/* register is best-effort after the note exists */
				}

				createdCount += 1;
			}
		} finally {
			this.sceneCreationInProgress = previousCreationLock;
		}

		const nextSeen = Array.from(seen);
		if (
			nextSeen.length !== this.settings.trackerSeenThreadIds.length
			|| nextSeen.some((id, index) => id !== this.settings.trackerSeenThreadIds[index])
		) {
			this.settings.trackerSeenThreadIds = nextSeen;
			this.settings.trackerImportSeeded = true;
			settingsDirty = true;
		}

		if (settingsDirty) {
			await this.saveSettings();
		}
		return createdCount;
	}

	collectMarkdownFiles(fileOrFolder: TAbstractFile, files: TFile[]): void {
		if (fileOrFolder instanceof TFile && fileOrFolder.extension === 'md') {
			files.push(fileOrFolder);
		} else if (fileOrFolder instanceof TFolder) {
			for (const child of fileOrFolder.children) {
				this.collectMarkdownFiles(child, files);
			}
		}
	}


	getCharacterNames(frontmatter: FrontmatterData): string[] {
		const characters = frontmatter['Characters'];
		if (!characters) {
			return [];
		}

		// Handle both array and single value
		if (Array.isArray(characters)) {
			return characters
				.map(c => frontmatterValueToString(c).trim())
				.filter(c => c.length > 0);
		} else if (typeof characters === 'string') {
			// Handle comma-separated string
			return characters.split(',').map(c => c.trim()).filter(c => c.length > 0);
		} else if (typeof characters === 'number' || typeof characters === 'boolean') {
			return [frontmatterValueToString(characters).trim()];
		}

		return [];
	}

	getSortedCharacterNames(frontmatter: FrontmatterData): string[] {
		return sortNamesAlphabetically(this.getCharacterNames(frontmatter));
	}

	/**
	 * Resolve muse_id for scene state queries (prefer first Characters entry owned by this user).
	 * Enables shared tracked-scene whose-turn without name-only matching.
	 */
	async resolveSceneMuseId(characters: string[]): Promise<string | null> {
		if (!characters.length) {
			return null;
		}
		try {
			const primaryUserId = await this.getPrimaryUserId();
			const muses = primaryUserId
				? await this.getMusesForUserIds([primaryUserId])
				: await this.fetchMusesListFromApi([]);
			for (const name of characters) {
				const match = this.findMuseMatch(muses, name);
				const mid = (match?.muse_id || '').trim();
				if (mid) {
					return mid;
				}
			}
		} catch (error) {
			console.debug('resolveSceneMuseId failed', error);
		}
		return null;
	}

	parseParticipantsFromFrontmatter(frontmatter: FrontmatterData): number {
		const raw = frontmatter['Participants'];
		const participants = typeof raw === 'number' && raw >= 1
			? raw
			: typeof raw === 'string'
				? parseInt(raw, 10)
				: 2;
		if (isNaN(participants) || participants < 1) {
			return 2;
		}
		return Math.min(participants, 99);
	}


	extractThreadIdFromUrl(url: string): string | null {
		if (!url || typeof url !== 'string') {
			return null;
		}

		// Discord URL formats:
		// Thread URL: https://discord.com/channels/GUILD_ID/CHANNEL_ID/THREAD_ID (3 IDs - extract last)
		// Channel/Thread URL: https://discord.com/channels/GUILD_ID/THREAD_ID (2 IDs - extract second)
		// Also handle canary.discord.com
		const match3 = url.match(/discord(?:app)?(?:canary)?\.com\/channels\/\d+\/\d+\/(\d+)/);
		if (match3) {
			return match3[1]; // Thread URL with 3 IDs
		}
		
		const match2 = url.match(/discord(?:app)?(?:canary)?\.com\/channels\/\d+\/(\d+)/);
		if (match2) {
			return match2[1]; // Channel/Thread URL with 2 IDs (thread ID is the channel ID)
		}
		
		return null;
	}


	private markdownViewsForFile(file: TFile): MarkdownView[] {
		const views: MarkdownView[] = [];
		this.app.workspace.iterateAllLeaves((leaf) => {
			const view = leaf.view;
			if (view instanceof MarkdownView && view.file?.path === file.path) {
				views.push(view);
			}
		});
		return views;
	}

	/**
	 * Update one frontmatter scalar without replacing the note.
	 * Open notes are edited in the editor buffer. processFrontMatter reads disk and
	 * the editor then reloads that disk copy, which drops unsaved writing.
	 */
	async updateFrontmatter(file: TFile, key: string, value: FrontmatterValue): Promise<void> {
		if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
			return;
		}
		const scalar = value;
		try {
			const views = this.markdownViewsForFile(file);
			if (views.length > 0) {
				for (const view of views) {
					const current = view.editor.getValue();
					const next = setFrontmatterScalar(current, key, scalar);
					if (!next || next === current) {
						continue;
					}
					const currentInfo = getFrontMatterInfo(current);
					const nextInfo = getFrontMatterInfo(next);
					const cursor = view.editor.getCursor();
					const scroll = view.editor.getScrollInfo();
					view.editor.replaceRange(
						next.slice(0, nextInfo.contentStart),
						{ line: 0, ch: 0 },
						offsetToEditorPos(current, currentInfo.exists ? currentInfo.contentStart : 0),
					);
					view.editor.setCursor(cursor);
					view.editor.scrollTo(scroll.left, scroll.top);
				}
				return;
			}

			await this.app.vault.process(file, (current) => {
				const next = setFrontmatterScalar(current, key, scalar);
				return next ?? current;
			});
		} catch {
			/* YAML parse errors leave the note unchanged; next poll retries */
		}
	}

	private linkFromNoteContent(content: string): string | null {
		const info = getFrontMatterInfo(content);
		if (!info.exists) {
			return null;
		}
		const match = content.slice(info.from, info.to).match(/^(["']?)Link\1[ \t]*:[ \t]*(.*)$/m);
		if (!match) {
			return null;
		}
		let value = match[2].trim();
		if (
			(value.startsWith('"') && value.endsWith('"'))
			|| (value.startsWith("'") && value.endsWith("'"))
		) {
			value = value.slice(1, -1);
		}
		return value || null;
	}

	/** Link from the metadata cache, or from disk when that cache has not caught up. */
	private async readSceneLink(file: TFile): Promise<string | null> {
		const cache = this.app.metadataCache.getFileCache(file);
		const frontmatter = this.getFrontmatter(cache);
		const cached = frontmatter?.['Link'];
		if (typeof cached === 'string' && cached.trim()) {
			return cached.trim();
		}
		try {
			return this.linkFromNoteContent(await this.app.vault.cachedRead(file));
		} catch {
			return null;
		}
	}

	/** Notes for this Discord thread, including same-titled notes the cache has not indexed yet. */
	private async notesLinkedToThread(threadId: string, title: string, cached: TFile[]): Promise<TFile[]> {
		const found = new Map<string, TFile>();
		for (const file of cached) {
			found.set(file.path, file);
		}
		for (const file of this.getSceneFiles()) {
			if (found.has(file.path) || !this.noteMatchesSceneTitle(file, title)) {
				continue;
			}
			const link = await this.readSceneLink(file);
			if (link && this.extractThreadIdFromUrl(link) === threadId) {
				found.set(file.path, file);
			}
		}
		return [...found.values()];
	}

	// ========= NEW COMMAND METHODS =========

	async createNewScene(): Promise<void> {
		/**Create a new scene with muse selection, thread link, location, name, and participants.*/
		if (this.sceneCreationInProgress) {
			return;
		}

		if (!this.getApiKey()) {
			new Notice('API key must be configured in settings.');
			return;
		}

		this.sceneCreationInProgress = true;
		this.sceneCreationKeymapScope = new Scope(this.app.scope);
		this.sceneCreationKeymapScope.register([], 'Enter', (evt) => {
			evt.preventDefault();
			return false;
		});
		this.app.keymap.pushScope(this.sceneCreationKeymapScope);
		try {
			// Flush the open note so Properties does not merge new-scene fields into it during the modal flow.
			const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
			if (activeView?.file) {
				await activeView.save();
			}
			await this.runCreateNewSceneFlow();
		} finally {
			if (this.sceneCreationKeymapScope) {
				this.app.keymap.popScope(this.sceneCreationKeymapScope);
				this.sceneCreationKeymapScope = null;
			}
			this.sceneCreationInProgress = false;
		}
	}

	async runCreateNewSceneFlow(): Promise<void> {
		// 1) Get muses from bot API for all configured user IDs
		let muses: MuseInfo[] = [];
		try {
			// Collect all user IDs (deduplicated) - now from API key
			const userIds = await this.getAllUserIds();
			if (userIds.length === 0) {
				new Notice('Failed to get user ID from API key. Please check your API key in settings.');
				return;
			}

			// Always use user_ids parameter for consistency with API
			const queryParam = `user_ids=${userIds.join(',')}`;

			const url = `${this.getBotApiUrl()}/api/v1/muses/list?${queryParam}`;

			const response = await requestUrl({
				url: url,
				method: 'GET',
				headers: this.getApiHeaders()
			});

			if (response.status === 200) {
				const data = parseJson<MusesListResponse>(response.text);
				muses = data.muses || [];
			} else {
				this.handleApiError(response, 'createNewScene - fetch muses');
				new Notice(`Failed to fetch muses: ${response.status}`);
				return;
			}
		} catch {
			new Notice('Failed to fetch muses from bot API. Check your API URL and connection.');
			return;
		}

		if (muses.length === 0) {
			new Notice('No muses found. Make sure you have muses created in Discord.');
			return;
		}

		muses = sortMusesAlphabetically(muses);
		const labels = displayLabelsForMuses(muses);
		const draft = await openCreateSceneModal({
			app: this.app,
			scenesFolder: this.settings.scenesFolder,
			muses: muses.map((muse, index) => ({ value: muse, label: labels[index] || muse.name })),
			roleplays: this.sceneRoleplayNames(),
			listSubfolders: (roleplay) => this.listSceneSubfolders(roleplay),
			roleplayForGuild: (guildId) => this.roleplayForGuild(guildId),
			layoutFolder: (roleplay, muse) => this.layoutFolderForRoleplay(roleplay, muse?.name || ''),
			parseThreadUrl: (url) => this.extractThreadInfoFromUrl(url),
			trapKeys: (modal, onEnter) => this.isolateWizardModal(modal, onEnter),
		});
		if (!draft) return;

		const selectedMuses = draft.muses;
		const characterNames = selectedMuses
			.map((muse) => muse.name.trim())
			.filter((name) => name.length > 0);
		const threadUrl = draft.threadUrl;
		const threadInfo = this.extractThreadInfoFromUrl(threadUrl);
		if (!threadInfo) {
			new Notice('Invalid Discord URL format.');
			return;
		}
		const location = draft.location;
		const sceneName = draft.sceneName;
		const participants = draft.participants;
		if (!characterNames.length) {
			new Notice('Choose at least one character.');
			return;
		}

		// 7) Create scene file
		const filePath = `${location}/${sceneName}.md`;
		const frontmatter: Record<string, FrontmatterValue> = {
			'Link': threadUrl,
			'Characters': characterNames,
			'Participants': participants,
			'Replied?': false,
			'Created': new Date().toISOString().split('T')[0],
		};

		// Add Roleplay property if enabled
		if (this.settings.trackRoleplay) {
			const roleplay = this.extractRoleplayFromPath(location);
			if (roleplay) {
				frontmatter['Roleplay'] = roleplay;
			}
		}

		// Add Is Active? property if enabled
		if (this.settings.trackIsActive) {
			frontmatter['Is Active?'] = true;
		}

		if (this.settings.trackSceneDate) {
			const trackedDate = await this.lookupTrackedSceneDate(threadInfo.threadId);
			if (trackedDate) {
				frontmatter[SCENE_DATE_KEY] = trackedDate;
				this.attachSceneDateIso(frontmatter, trackedDate);
			}
		}

		const content = this.formatFrontmatterYaml(frontmatter);

		// Ensure all folders in the path exist (create recursively)
		const segs = location.split("/").filter(Boolean);
		let currentPath = segs[0];
		
		// Ensure root folder exists
		let abs = this.app.vault.getAbstractFileByPath(currentPath);
		if (!abs) {
			await this.app.vault.createFolder(currentPath);
		}
		
		// Create nested folders
		for (let i = 1; i < segs.length; i++) {
			currentPath += "/" + segs[i];
			const folder = this.app.vault.getAbstractFileByPath(currentPath);
			if (!folder) {
				await this.app.vault.createFolder(currentPath);
			}
		}

		this.markFileRecentlyCreated(filePath);

		// Create file
		const createdFile = await this.app.vault.create(filePath, content);

		// 8) Link the vault scene to the current Discord-side thread tracker.
		try {
			const primaryUserId = await this.getPrimaryUserId();
			if (!primaryUserId) {
				new Notice('Failed to get user ID from API key. Please check your API key in settings.');
				return;
			}
			
			const registerResponse = await this.registerScene({
				threadId: threadInfo.threadId,
				userId: primaryUserId,
				scenePath: createdFile.path,
				characters: characterNames,
				participants: participants,
				guildId: threadInfo.guildId || null,
				isActive: true,
			});

			if (registerResponse.status === 200) {
				this.sceneMetadataSyncCache.set(
					createdFile.path,
					metadataFingerprint(characterNames, participants)
				);
				// Add to Base if configured
				try {
					if (this.settings.basePath) {
						await this.addSceneToBase(createdFile, frontmatter);
					}
				} catch {
					/* Base table update is optional */
				}

				new Notice(`Scene created: ${sceneName}`);
				await this.app.workspace.getLeaf(true).openFile(createdFile);
			} else if (registerResponse.status === 401) {
				// Authentication error - show helpful message
				this.handleApiError(registerResponse, 'createNewScene - track thread');
				new Notice('Scene created but failed to track with bot: Authentication failed. Check your API key.');
			} else {
				new Notice(`Scene created but failed to track with bot: ${registerResponse.status}`);
			}
		} catch (error) {
			new Notice(`Scene created but failed to track with bot: ${getErrorMessage(error)}`);
		}
	}

	// ========= BASE INTEGRATION =========

	/** Ensure each segment of `folderPath` exists under the vault root. */
	async ensureFolderPathExists(folderPath: string): Promise<void> {
		const normalized = vaultPath(folderPath);
		if (!normalized) return;
		const parts = normalized.split('/').filter((p) => p.length > 0);
		let acc = '';
		for (const part of parts) {
			acc = acc ? `${acc}/${part}` : part;
			const existing = this.app.vault.getAbstractFileByPath(acc);
			if (!existing) {
				await this.app.vault.createFolder(acc);
			}
		}
	}

	/**
	 * YAML for a native Obsidian Base listing scene notes under the scenes folder,
	 * with columns aligned to MultiMuse frontmatter and plugin toggles.
	 */
	buildSceneBaseYaml(scenesFolder: string): string {
		const folderLit = JSON.stringify(scenesFolder);
		const lines: string[] = [
			'# MultiMuse Tracker — generated Base (safe to edit in Obsidian)',
			'filters:',
			'  and:',
			'    - file.ext == "md"',
			`    - file.inFolder(${folderLit})`,
		];
		if (this.settings.trackIsActive) {
			lines.push('    - \'note["Is Active?"] == true\'');
		}
		lines.push(
			'properties:',
			'  file.name:',
			'    displayName: Scene',
			'  file.path:',
			'    displayName: Path',
			'  Link:',
			'    displayName: Link',
			'  Characters:',
			'    displayName: Characters',
		);
		if (this.settings.trackRoleplay) {
			lines.push('  Roleplay:', '    displayName: Roleplay');
		}
		lines.push(
			'  Participants:',
			'    displayName: Participants',
			"  'Replied?':",
			'    displayName: Replied?',
		);
		if (this.settings.trackIsActive) {
			lines.push("  'Is Active?':", '    displayName: Is Active?');
		}
		if (this.settings.trackSceneDate) {
			lines.push(
				`  '${SCENE_DATE_KEY}':`,
				`    displayName: ${SCENE_DATE_KEY}`,
				`  '${SCENE_DATE_ISO_KEY}':`,
				`    displayName: ${SCENE_DATE_ISO_KEY}`,
			);
		}
		lines.push(
			'  Created:',
			'    displayName: Created',
			'views:',
			'  - type: table',
			'    name: Roleplay Tracker',
			'    order:',
			'      - file.name',
			'      - Link',
			'      - Characters',
		);
		if (this.settings.trackRoleplay) {
			lines.push('      - Roleplay');
		}
		lines.push(
			'      - Participants',
			"      - 'Replied?'",
		);
		if (this.settings.trackIsActive) {
			lines.push("      - 'Is Active?'");
		}
		if (this.settings.trackSceneDate) {
			lines.push(`      - '${SCENE_DATE_KEY}'`, `      - '${SCENE_DATE_ISO_KEY}'`);
		}
		lines.push('      - Created');
		if (this.settings.trackSceneDate) {
			lines.push(
				'  - type: calendar',
				'    name: Scene Calendar',
				'    filters:',
				'      and:',
				'        - file.ext == "md"',
				`        - file.inFolder(${folderLit})`,
			);
			if (this.settings.trackIsActive) {
				lines.push('        - \'note["Is Active?"] == true\'');
			}
			// Calendar Bases getAsPropertyId expects note.PropName (not note["Prop Name"] filter syntax).
			lines.push(`    startDate: note.${SCENE_DATE_ISO_KEY}`);
		}
		return lines.join('\n') + '\n';
	}

	/** Starter markdown table compatible with this plugin's markdown Base integration. */
	buildMarkdownTrackerStub(): string {
		return [
			'# MultiMuse scene tracker',
			'',
			'Rows below are appended when you create or sync scenes if **Obsidian Base Path** points to this file.',
			'',
			'| Scene | Characters | Link | Participants | Replied? |',
			'|-------|------------|------|--------------|----------|',
			'',
		].join('\n');
	}

	/**
	 * Create the configured scenes folder (if missing), then a new Base or markdown tracker file.
	 * If **Obsidian Base Path** is empty, creates `<Scenes Folder>/Roleplay Tracker.base` and saves that path.
	 */
	async initializeMultimuseWorkspace(): Promise<void> {
		const scenesFolder = vaultPath(this.settings.scenesFolder);
		if (!scenesFolder) {
			new Notice('Set scenes folder in MultiMuse tracker settings first.');
			return;
		}

		const configuredBase = vaultPath(this.settings.basePath);

		let targetBasePath: string;
		if (!configuredBase) {
			targetBasePath = `${scenesFolder}/Roleplay Tracker.base`;
		} else {
			targetBasePath = configuredBase;
		}

		const ext = (targetBasePath.split('.').pop() || '').toLowerCase();
		if (ext !== 'base' && ext !== 'md') {
			new Notice('Obsidian base path must end in .base or .md, or leave it empty to create Roleplay Tracker.base under your scenes folder.');
			return;
		}

		try {
			await this.ensureFolderPathExists(scenesFolder);

			const existing = this.app.vault.getAbstractFileByPath(targetBasePath);
			if (existing) {
				new Notice(`Already exists: ${targetBasePath}. Remove it or change Obsidian base path in settings, then run again.`);
				return;
			}

			const parent = targetBasePath.includes('/')
				? targetBasePath.slice(0, targetBasePath.lastIndexOf('/'))
				: '';
			if (parent) {
				await this.ensureFolderPathExists(parent);
			}

			const body = ext === 'base'
				? this.buildSceneBaseYaml(scenesFolder)
				: this.buildMarkdownTrackerStub();

			await this.app.vault.create(targetBasePath, body);

			this.settings.basePath = targetBasePath;
			await this.saveSettings();

			new Notice(
				ext === 'base'
					? `Created Base and set path: ${targetBasePath}`
					: `Created markdown tracker and set path: ${targetBasePath}`,
			);
		} catch (error) {
			new Notice(`Could not initialize workspace: ${getErrorMessage(error)}`);
		}
	}

	async addSceneToBase(file: TFile, frontmatter: FrontmatterData): Promise<void> {
		/**Add scene to Obsidian Base with characters as variables.*/
		if (!this.settings.basePath) return;

		try {
			const baseFile = this.app.vault.getAbstractFileByPath(this.settings.basePath);
			if (!baseFile || !(baseFile instanceof TFile)) {
				return;
			}

			// Skip .base files - they use a special format that we shouldn't modify directly
			// Base plugin should handle its own format
			if (baseFile.extension === 'base') {
				return;
			}

			// Only handle .md files with markdown tables
			if (baseFile.extension !== 'md') {
				return;
			}

			// Read Base file
			const characters = this.getCharacterNames(frontmatter);
			const link = frontmatterValueToString(frontmatter['Link']);
			const participants = frontmatterValueToString(frontmatter['Participants'], '2');
			const replied = frontmatterValueToString(frontmatter['Replied?'], 'false');
			const recordLine = `| ${file.basename} | ${characters.join(', ')} | ${link} | ${participants} | ${replied} |\n`;
			const tableHeader = '| Scene | Characters | Link | Participants | Replied? |\n|-------|------------|------|--------------|----------|\n';

			await this.app.vault.process(baseFile, (baseContent) => {
				if (baseContent.includes(`| ${file.basename} |`)) {
					return baseContent;
				}
				if (baseContent.includes('|')) {
					return baseContent + recordLine;
				}
				return tableHeader + recordLine;
			});
		} catch {
			/* markdown tracker table update is optional */
		}
	}

	// ========= HELPER METHODS =========

	extractThreadInfoFromUrl(url: string): { threadId: string; guildId: string | null; channelId?: string } | null {
		// Discord URL formats:
		// Thread in channel: https://discord.com/channels/GUILD_ID/CHANNEL_ID/THREAD_ID
		// Standalone thread: https://discord.com/channels/GUILD_ID/THREAD_ID (thread ID = channel ID)
		const match3 = url.match(/discord(?:app)?(?:canary)?\.com\/channels\/(\d+)\/(\d+)\/(\d+)/);
		if (match3) {
			// 3-part URL: GUILD_ID/CHANNEL_ID/THREAD_ID - thread ID is the last one
			return { guildId: match3[1], channelId: match3[2], threadId: match3[3] };
		}
		
		const match2 = url.match(/discord(?:app)?(?:canary)?\.com\/channels\/(\d+)\/(\d+)/);
		if (match2) {
			// 2-part URL: GUILD_ID/THREAD_ID - could be a standalone thread or channel
			// In this case, the thread ID is the same as the channel ID
			return { guildId: match2[1], threadId: match2[2] };
		}
		
		return null;
	}

	/**
	 * Extract the Roleplay property from a folder path.
	 * Roleplay is the first folder under the scenes folder.
	 * @param folderPath Full folder path (e.g., "RP Scenes/For The Greeks/Twin Flames")
	 * @returns Roleplay name (e.g., "For The Greeks") or null if path is invalid
	 */
	extractRoleplayFromPath(folderPath: string): string | null {
		const RP_ROOT = this.settings.scenesFolder;
		if (!folderPath.startsWith(RP_ROOT + "/")) {
			return null;
		}
		
		// Remove RP_ROOT prefix and split
		const relPath = folderPath.slice(RP_ROOT.length + 1);
		const parts = relPath.split("/").filter(p => p.length > 0);
		
		// First part is the Roleplay
		return parts.length > 0 ? parts[0] : null;
	}

	async selectSceneLocation(context?: string): Promise<string | null> {
		/**Select or create scene location folder.
		 * @param context Optional context string (e.g., muse name) to display in the prompt
		 */
		const RP_ROOT = this.settings.scenesFolder;
		const dirSet = new Set<string>();

		// Only scan the configured scenes folder (not vault.getFiles()).
		for (const file of this.getSceneFiles()) {
			const parts = file.path.split("/");
			parts.pop();
			if (parts.length >= 2) {
				for (let i = 2; i <= parts.length; i++) {
					const dirPath = parts.slice(0, i).join("/");
					dirSet.add(dirPath);
				}
			}
		}

		let options = Array.from(dirSet)
			.map((fullPath) => fullPath.slice(RP_ROOT.length + 1))
			.filter(Boolean)
			.sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" }));

		// Always add the option to create a new folder path
		options.push("+ New folder path…");

		// Build title with context if provided
		const suggesterTitle = context 
			? `Select location for ${context}`
			: 'Select scene location';
		
		const choiceIndex = await this.showSuggester(options, options, suggesterTitle);
		if (choiceIndex === null) {
			return null;
		}

		const choice = options[choiceIndex];
		if (!choice) return null;

		let relPath: string;
		if (choice === "+ New folder path…") {
			const promptMsg = context
				? `Folder under "${RP_ROOT}" for ${context} (e.g. For the Greeks/Twin Flames)`
				: `Folder under "${RP_ROOT}" (e.g. For the Greeks/Twin Flames)`;
			const input = await this.showInputPrompt(promptMsg);
			if (!input) return null;
			relPath = vaultPath(input);
		} else {
			relPath = choice;
		}

		return `${RP_ROOT}/${relPath}`;
	}

	/**
	 * Keep wizard keystrokes on the modal so Enter does not reach the markdown editor behind it.
	 */
	isolateWizardModal(modal: Modal, onEnter?: () => void): void {
		modal.shouldRestoreSelection = false;
		modal.modalEl.setAttr('tabindex', '-1');

		modal.scope.register([], 'Enter', (evt) => {
			onEnter?.();
			evt.preventDefault();
			return false;
		});

		const trapEnter = (evt: KeyboardEvent) => {
			if (evt.key === 'Enter') {
				evt.preventDefault();
				evt.stopPropagation();
			}
		};
		modal.modalEl.addEventListener('keydown', trapEnter, { capture: true });
		modal.containerEl.addEventListener('keydown', trapEnter, { capture: true });
	}

	showSuggester<T>(items: string[], _values: T[], title?: string): Promise<number | null> {
		return new Promise((resolve) => {
			const modal = new (class extends Modal {
				selectedIndex: number | null = null;
				items: string[];
				titleText: string;
				host: MultimuseObsidian;

				constructor(app: App, items: string[], titleText: string | undefined, host: MultimuseObsidian) {
					super(app);
					this.items = items;
					this.titleText = titleText || 'Select an option';
					this.host = host;
				}

				onOpen() {
					this.host.isolateWizardModal(this);
					const { contentEl } = this;
					contentEl.empty();
					this.setTitle(this.titleText);
					
					// If title contains context (e.g., "for muse X"), extract and display prominently
					if (this.titleText.includes('for')) {
						// Extract the muse name from the title
						const match = this.titleText.match(/for (.+)$/);
						if (match) {
							const contextInfo = match[1];
							const infoEl = contentEl.createDiv({
								cls: 'multimuse-scene-context'
							});
							infoEl.createEl('strong', { 
								text: `Creating scene file for: ${contextInfo}`,
								cls: 'multimuse-scene-context-title'
							});
						}
						contentEl.createEl('p', {
							text: 'Choose where to create the scene file:',
							cls: 'multimuse-scene-location-desc'
						});
					}

					let firstButton: HTMLElement | null = null;
					this.items.forEach((item, index) => {
						const button = contentEl.createEl('button', {
							text: item,
							cls: ['mod-cta', 'multimuse-suggester-button']
						});
						if (!firstButton) {
							firstButton = button;
						}
						button.onclick = () => {
							this.selectedIndex = index;
							this.close();
						};
					});

					window.requestAnimationFrame(() => {
						(firstButton ?? this.modalEl).focus();
					});
				}

				onClose() {
					resolve(this.selectedIndex);
				}
			})(this.app, items, title, this);

			modal.open();
		});
	}

	showInputPrompt(prompt: string, defaultValue?: string): Promise<string | null> {
		return new Promise((resolve) => {
			const modal = new (class extends Modal {
				inputEl!: HTMLInputElement;
				value: string | null = null;
				cancelled = false;
				host: MultimuseObsidian;
				promptText: string;
				defaultText: string;

				constructor(app: App, host: MultimuseObsidian, promptText: string, defaultText?: string) {
					super(app);
					this.host = host;
					this.promptText = promptText;
					this.defaultText = defaultText || '';
				}

				confirm(): void {
					const trimmed = this.inputEl.value.trim();
					this.value = trimmed || null;
					this.close();
				}

				onOpen() {
					this.host.isolateWizardModal(this, () => this.confirm());
					this.setTitle(this.promptText);
					const { contentEl } = this;
					contentEl.empty();

					this.inputEl = contentEl.createEl('input', {
						type: 'text',
						cls: 'multimuse-input',
					});
					this.inputEl.value = this.defaultText;

					new Setting(contentEl)
						.addButton((btn) => btn
							.setButtonText('Continue')
							.setCta()
							.onClick(() => this.confirm()))
						.addButton((btn) => btn
							.setButtonText('Cancel')
							.onClick(() => {
								this.cancelled = true;
								this.close();
							}));

					window.requestAnimationFrame(() => {
						this.inputEl.focus();
						this.inputEl.select();
					});
				}

				onClose() {
					resolve(this.cancelled ? null : this.value);
				}
			})(this.app, this, prompt, defaultValue);

			modal.open();
		});
	}

	private resolveEditorFile(ctx: MarkdownView | MarkdownFileInfo): TFile | null {
		if (ctx.file instanceof TFile) return ctx.file;
		return this.app.workspace.getActiveViewOfType(MarkdownView)?.file ?? null;
	}

	private rememberEditorSelection(editor: Editor): void {
		const sel = editor.getSelection() || this.getCmSelection(editor);
		if (sel) this.lastEditorSelection = sel;
	}

	private getCmSelection(editor: Editor): string {
		const cm = (editor as unknown as {
			cm?: {
				state?: {
					sliceDoc?: (from: number, to: number) => string;
					selection?: { main?: { from: number; to: number }; ranges?: { from: number; to: number }[] };
				};
			};
		}).cm;
		const state = cm?.state;
		if (!state) return '';
		const main = state.selection?.main ?? state.selection?.ranges?.[0];
		if (!main || main.from === main.to) return '';
		if (typeof state.sliceDoc === 'function') {
			return state.sliceDoc(main.from, main.to);
		}
		return '';
	}

	/** Mobile toolbar taps often clear the visual selection before the command runs. */
	private getEditorSelection(editor: Editor): string {
		const live = editor.getSelection();
		if (live) {
			this.lastEditorSelection = live;
			return live;
		}
		const fromCm = this.getCmSelection(editor);
		if (fromCm) {
			this.lastEditorSelection = fromCm;
			return fromCm;
		}
		return this.lastEditorSelection;
	}

	/**
	 * Fetch guild members from the bot API using guild_id from the current note's Link property,
	 * then insert a Discord mention <@userId> at the cursor (or replace selection).
	 */
	async insertMentionAtCursor(editor: Editor, file: TFile): Promise<void> {
		const cache = this.app.metadataCache.getFileCache(file);
		const frontmatter = this.getFrontmatter(cache);
		if (!frontmatter) {
			new Notice('No frontmatter. Add a link property (Discord thread URL) to this note.');
			return;
		}
		const link = frontmatter['Link'];
		if (typeof link !== 'string') {
			new Notice('No link property. Add the Discord thread URL to frontmatter to use @ mentions.');
			return;
		}
		const threadInfo = this.extractThreadInfoFromUrl(link);
		if (!threadInfo?.guildId) {
			new Notice('Link is not a valid Discord channel URL (could not get server ID).');
			return;
		}
		if (!this.getApiKey()) {
			new Notice('API key required in plugin settings to fetch server members.');
			return;
		}
		let members: GuildMember[];
		try {
			const url = `${this.getBotApiUrl()}/api/v1/guilds/${threadInfo.guildId}/members`;
			const response = await requestUrl({
				url,
				method: 'GET',
				headers: this.getApiHeaders()
			});
			if (response.status !== 200) {
				if (!this.handleApiError(response, 'insertMention - guild members')) {
					new Notice('Could not load server members. Check API and that the bot is in the server.');
				}
				return;
			}
			const data = parseJson<GuildMembersResponse>(response.text);
			members = data.members || [];
		} catch {
			new Notice('Failed to fetch server members. Check connection and API key.');
			return;
		}
		if (members.length === 0) {
			new Notice('No members returned for this server. Bot may need server members intent.');
			return;
		}
		const sortedMembers = [...members].sort((a, b) => {
			const aName = a.display_name || a.username;
			const bName = b.display_name || b.username;
			return aName.localeCompare(bName, undefined, { sensitivity: 'base' });
		});
		const labels = sortedMembers.map(m => {
			const d = m.display_name || m.username;
			return m.username !== d ? `${d} (@${m.username})` : d;
		});
		const idx = await this.showSuggester(labels, sortedMembers, 'Insert @ mention – choose user');
		if (idx === null || idx < 0) return;
		const chosen = sortedMembers[idx];
		const mention = `<@${chosen.id}>`;
		const sel = editor.getSelection();
		if (sel) {
			editor.replaceSelection(mention);
		} else {
			editor.replaceRange(mention, editor.getCursor());
		}
		new Notice(`Inserted @${chosen.display_name || chosen.username}`);
	}

	async sendSelectionAsMuse(editor: Editor, file: TFile): Promise<void> {
		/**Send selected text as a muse to Discord thread from frontmatter properties.*/
		const selection = this.getEditorSelection(editor);
		if (!selection || selection.trim().length === 0) {
			new Notice('No text selected. Please select text to send as muse.');
			return;
		}

		// Get frontmatter
		const cache = this.app.metadataCache.getFileCache(file);
		const frontmatter = this.getFrontmatter(cache);
		if (!frontmatter) {
			new Notice('File does not have frontmatter. Please add link and characters properties.');
			return;
		}

		// Extract link and characters
		const link = frontmatter?.['Link'];
		if (typeof link !== 'string') {
			new Notice('No link property found in frontmatter. Please add a Discord thread URL.');
			return;
		}

		const characters = this.getSortedCharacterNames(frontmatter);
		if (characters.length === 0) {
			new Notice('No characters property found in frontmatter. Please add at least one character name.');
			return;
		}

		// Extract thread ID from link
		const threadId = this.extractThreadIdFromUrl(link);
		if (!threadId) {
			new Notice('Invalid Discord URL format in link property.');
			return;
		}

		// Select muse if multiple characters
		let selectedMuse: string;
		if (characters.length === 1) {
			selectedMuse = characters[0];
		} else {
			const museIndex = await this.showSuggester(characters, characters);
			if (museIndex === null || museIndex < 0) {
				return;
			}
			selectedMuse = characters[museIndex];
		}

		const primaryUserId = this.settings.cachedUserId || await this.getPrimaryUserId();
		if (!primaryUserId) {
			new Notice('Failed to get user ID from API key. Please check your API key in settings.');
			return;
		}

		let muses = this.museCache.get(primaryUserId) ?? [];
		if (muses.length === 0) {
			muses = await this.getMusesForUserIds([primaryUserId], { forceRefresh: true });
		} else {
			void this.syncMuses();
		}
		const resolved = await this.resolveMuseForPost(muses, selectedMuse);
		if (resolved.cancelled) {
			return;
		}
		const matchedMuse = resolved.muse;
		const sendAsLabel = museLabelInList(muses, matchedMuse, selectedMuse);

		this.lastEditorSelection = '';
		new Notice(`Sending as ${sendAsLabel}…`);

		const postBody: Record<string, unknown> = {
			thread_id: threadId,
			muse_name: matchedMuse?.name || selectedMuse,
			content: selection.trim(),
			user_id: primaryUserId,
		};

		void this.deliverPostAsMuse(matchedMuse?.name || selectedMuse, primaryUserId, threadId, postBody, file, matchedMuse);
	}

	private async applyMuseWrappersToPost(
		postBody: Record<string, unknown>,
		threadId: string,
		primaryUserId: string,
		matchedMuse: MuseInfo,
		selectedMuse: string
	): Promise<void> {
		const icRaw = typeof postBody.content === 'string' ? postBody.content : '';
		const { header, footer } = await this.resolveMuseWrappers(
			threadId,
			primaryUserId,
			matchedMuse,
			selectedMuse
		);
		if ((header || footer) && canPreapplyWrappers(icRaw, header, footer)) {
			postBody.content = composeChunkForSend(icRaw, header, footer);
			postBody.wrappers_preapplied = true;
		}
	}

	private async deliverPostAsMuse(
		selectedMuse: string,
		primaryUserId: string,
		threadId: string,
		postBody: Record<string, unknown>,
		sceneFile?: TFile,
		resolvedMuse?: MuseInfo
	): Promise<void> {
		try {
			await this.yieldPollSlot();

			let muses = this.museCache.get(primaryUserId) ?? [];
			let matchedMuse = resolvedMuse ?? this.findMuseMatch(muses, selectedMuse);
			if (!matchedMuse?.muse_id) {
				muses = await this.getMusesForUserIds([primaryUserId], { forceRefresh: true });
				const alreadyResolved = resolvedMuse;
				if (alreadyResolved) {
					matchedMuse = muses.find((muse) => musesLookLikeSameCopy(muse, alreadyResolved)) ?? alreadyResolved;
				} else {
					matchedMuse = this.findMuseMatch(muses, selectedMuse);
				}
			}
			if (matchedMuse?.muse_id) {
				postBody.muse_id = matchedMuse.muse_id;
			}
			if (matchedMuse) {
				await this.applyMuseWrappersToPost(
					postBody,
					threadId,
					primaryUserId,
					matchedMuse,
					selectedMuse
				);
			}

			let response = await this.apiPostJson('/api/v1/messages/post', postBody);

			if (response.status === 403 && !matchedMuse) {
				muses = await this.getMusesForUserIds([primaryUserId], { forceRefresh: true });
				matchedMuse = this.findMuseMatch(muses, selectedMuse);
				if (matchedMuse) {
					if (matchedMuse.muse_id) {
						postBody.muse_id = matchedMuse.muse_id;
					}
					if (!postBody.wrappers_preapplied) {
						await this.applyMuseWrappersToPost(
							postBody,
							threadId,
							primaryUserId,
							matchedMuse,
							selectedMuse
						);
					}
					response = await this.apiPostJson('/api/v1/messages/post', postBody);
				} else if (muses.length > 0) {
					new Notice(`Muse "${selectedMuse}" not found. Available: ${displayLabelsForMuses(muses).join(', ')}`);
					return;
				}
			}

			if (response.status === 200 || response.status === 202) {
				new Notice(`Message sent as ${museLabelInList(muses, matchedMuse, selectedMuse)}!`);
				if (sceneFile) {
					await this.updateFrontmatter(sceneFile, 'Replied?', true);
				}
				void this.syncMuses();
			} else if (!this.handleApiError(response, 'sendSelectionAsMuse - post message')) {
				new Notice(`Failed to send message: ${readApiErrorMessage(response)}`);
			}
		} catch (error) {
			new Notice(`Failed to send message: ${getErrorMessage(error)}`);
		}
	}
}

class MultimuseObsidianSettingTab extends PluginSettingTab {
	plugin: MultimuseObsidian;

	constructor(app: App, plugin: MultimuseObsidian) {
		super(app, plugin);
		this.plugin = plugin;
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		return [
			{
				name: 'Enable polling',
				desc: 'Automatically check Discord threads for new replies',
				render: (setting: Setting) => {
					setting.addToggle(toggle => toggle
						.setValue(this.plugin.settings.enabled)
						.onChange(value => void this.setPollingEnabled(value)));
				},
			},
			{
				name: 'Poll interval (minutes)',
				desc: 'How often to check for new replies',
				render: (setting: Setting) => {
					setting.addSlider(slider => slider
						.setLimits(5, 60, 5)
						.setValue(this.plugin.settings.pollInterval)
						.onChange(value => void this.setPollInterval(value)));
				},
			},
			{
				name: 'Scenes folder',
				desc: 'Folder containing your scene files',
				control: { type: 'text', key: 'scenesFolder', placeholder: 'RP Scenes' },
			},
			{
				name: 'Obsidian base path',
				desc: 'Path to your Obsidian base file (for example RP Scenes/Roleplay Tracker.base). Leave empty and use Initialize workspace to create one.',
				control: { type: 'text', key: 'basePath', placeholder: 'RP Scenes/Roleplay Tracker.base' },
			},
			{
				name: 'Initialize workspace',
				desc: 'Create your scenes folder and tracker base from the paths above.',
				action: () => {
					void this.plugin.initializeMultimuseWorkspace();
				},
			},
			{
				type: 'group',
				heading: 'Import from tracker',
				items: [
					{
						name: 'Auto-create notes from tracker',
						desc: 'After you turn this on, new /track add and StageHand scene opens get a note immediately. Existing tracker history is not imported. A new scene in a persistent hub still gets a new note.',
						render: (setting: Setting) => {
							setting.addToggle(toggle => toggle
								.setValue(this.plugin.settings.autoCreateFromTracker)
								.onChange(value => void this.plugin.onAutoCreateFromTrackerChanged(value)));
						},
					},
					{
						name: 'Import unfiled tracked scenes',
						desc: 'Create notes for open (unarchived) tracked threads that are not already in the vault. A new StageHand scene in a persistent hub creates a new note even if that thread was imported before.',
						action: () => {
							void this.plugin.importUnfiledTrackedScenesNow();
						},
					},
					{
						name: 'Server folders',
						desc: this.serverFolderSettingsDesc(),
					},
					{
						name: 'Load servers from tracker',
						desc: 'Fill the list below from Discord servers on your tracker. Matching existing folders is case-insensitive.',
						action: () => {
							void this.refreshServerFolderList();
						},
					},
					...this.serverFolderSettingItems(),
				],
			},
			{
				type: 'group',
				heading: 'Scene properties',
				items: [
					{
						name: 'Track roleplay property',
						desc: 'Add a Roleplay property to new scene files from the selected folder name.',
						control: { type: 'toggle', key: 'trackRoleplay' },
					},
					{
						name: 'Track is active? property',
						desc: 'Add an Is Active? property to new scene files (defaults to true).',
						control: { type: 'toggle', key: 'trackIsActive' },
					},
					{
						name: 'Track scene date property',
						desc: 'Add Scene Date (freeform) and SceneDate (Gregorian YYYY-MM-DD for Calendar Bases) from StageHand. Fills blanks only; does not overwrite values you set.',
						control: { type: 'toggle', key: 'trackSceneDate' },
					},
					{
						name: 'Obsidian as source of truth',
						desc: 'Push Characters and Participants edits from scene frontmatter to MultiMuse using the thread id in Link.',
						render: (setting: Setting) => {
							setting.addToggle(toggle => toggle
								.setValue(this.plugin.settings.obsidianSourceOfTruth)
								.onChange(value => void this.setSourceOfTruth(value)));
						},
					},
				],
			},
			{
				name: 'API key',
				desc: 'Saved in the Obsidian keychain. Generate one with /api generate in Discord DMs with the MultiMuse bot, or pick a secret you already saved. Your user ID is detected from the key.',
				aliases: ['token', 'keychain', 'secret', 'password'],
				render: (setting: Setting) => {
					this.mountApiKeySetting(setting);
				},
			},
			{
				name: 'Detected user ID',
				desc: 'Your Discord user ID, detected from the API key.',
				visible: () => !!this.plugin.settings.cachedUserId,
				render: (setting: Setting) => {
					setting.addText(text => {
						text.setValue(this.plugin.settings.cachedUserId);
						text.setDisabled(true);
					});
				},
			},
			{
				name: 'Sync muses',
				desc: 'Refresh muse names from the MultiMuse API.',
				action: () => {
					void this.plugin.syncMuses().then(() => new Notice('Muses synced!'));
				},
			},
					{
						name: 'Manual check',
						desc: 'Check Discord threads now (also fills blank Scene Dates when that property is on).',
						action: () => {
							void this.plugin.checkAllThreads({ force: true });
							new Notice('Checking Discord threads...');
						},
					},
					{
						name: 'Fill blank Scene Dates',
						desc: 'Write Scene Date + SceneDate (when Gregorian-parseable) onto active notes that are missing them. Use SceneDate as the Calendar Bases start date.',
						action: () => {
							void this.plugin.fillBlankSceneDatesNow();
						},
					},
			{
				type: 'group',
				heading: 'How it works',
				items: [
					{
						name: 'Scene matching',
						desc: 'Scenes need a Link (Discord thread URL) and Characters in frontmatter. Polling updates Replied? Auto-create (off by default) only files new tracks after you turn it on.',
					},
					{
						name: 'API key',
						desc: 'Generate a key with /api generate in Discord DMs with the bot. Auto-create can file new tracked threads into server folders.',
					},
				],
			},
		];
	}

	private listKnownGuildIds(): string[] {
		return Array.from(new Set([
			...Object.keys(this.plugin.settings.guildFolderMap || {}),
			...Object.keys(this.plugin.settings.guildNameCache || {}),
		])).filter((guildId) => /^\d+$/.test(guildId) && guildId !== '0')
			.sort((a, b) => {
				const nameA = this.plugin.settings.guildNameCache[a] || a;
				const nameB = this.plugin.settings.guildNameCache[b] || b;
				return nameA.localeCompare(nameB, undefined, { sensitivity: 'base' });
			});
	}

	private serverFolderSettingsDesc(): string {
		const scenesFolder = this.plugin.settings.scenesFolder || 'RP Scenes';
		return this.listKnownGuildIds().length > 0
			? `Folder under "${scenesFolder}" for each Discord server, and how new or imported scenes are nested inside it.`
			: `Folders appear here after Load servers, a poll, or Import now. Matching existing folders under "${scenesFolder}" is case-insensitive.`;
	}

	private serverFolderSettingItems(): Array<{
		name: string;
		desc: string;
		render: (setting: Setting) => void;
	}> {
		return this.listKnownGuildIds().map((guildId) => {
			const label = this.plugin.settings.guildNameCache[guildId] || guildId;
			return {
				name: label,
				desc: `Server ${guildId}`,
				render: (setting: Setting) => {
					this.attachServerFolderControls(setting, guildId);
				},
			};
		});
	}

	private refreshSettingsView(): void {
		this.update();
	}

	private async refreshServerFolderList(): Promise<void> {
		if (!this.plugin.getApiKey()) {
			new Notice('API key must be configured in settings.');
			return;
		}
		const userId = await this.plugin.getPrimaryUserId();
		if (!userId) {
			new Notice('Failed to get user ID from API key. Please check your API key.');
			return;
		}
		try {
			const trackedUrl = `${this.plugin.getBotApiUrl()}/api/v1/threads/tracked?user_id=${userId}`;
			const trackedResponse = await requestUrl({
				url: trackedUrl,
				method: 'GET',
				headers: this.plugin.getApiHeaders(),
				throw: false,
			});
			if (trackedResponse.status !== 200) {
				this.plugin.handleApiError(trackedResponse, 'refreshServerFolderList');
				new Notice('Failed to load servers from tracker.');
				return;
			}
			const trackedData = parseJson<TrackedThreadsResponse>(trackedResponse.text);
			for (const thread of trackedData.threads || []) {
				const guildId = thread.guild_id != null ? String(thread.guild_id).trim() : '';
				if (!isUsableGuildId(guildId)) {
					continue;
				}
				if (thread.guild_name) {
					this.plugin.rememberGuildName(guildId, thread.guild_name);
				} else if (!this.plugin.settings.guildNameCache[guildId]) {
					this.plugin.settings.guildNameCache[guildId] = guildId;
				}
			}
			await this.plugin.saveSettings();
			const count = this.listKnownGuildIds().length;
			this.refreshSettingsView();
			if (count === 0) {
				new Notice('No Discord servers on your tracker yet.');
			} else {
				new Notice(`${count} server(s) ready for folder mapping.`);
			}
		} catch (error) {
			new Notice(`Failed to load servers: ${getErrorMessage(error)}`);
		}
	}

	private attachServerFolderControls(setting: Setting, guildId: string): void {
		setting.addText(text => text
			.setPlaceholder('Roleplay folder')
			.setValue(this.plugin.settings.guildFolderMap[guildId] || '')
			.onChange(async (value) => {
				const folder = vaultPath(value);
				if (folder) {
					this.plugin.settings.guildFolderMap[guildId] = folder;
				} else {
					delete this.plugin.settings.guildFolderMap[guildId];
				}
				await this.plugin.saveSettings();
			}));
		setting.addDropdown(dropdown => {
			for (const [value, label] of Object.entries(SCENE_FOLDER_LAYOUT_OPTIONS)) {
				dropdown.addOption(value, label);
			}
			dropdown.setValue(this.plugin.folderLayoutForGuild(guildId));
			dropdown.onChange(async (value) => {
				if (!isSceneFolderLayout(value) || value === 'flat') {
					delete this.plugin.settings.guildFolderLayout[guildId];
				} else {
					this.plugin.settings.guildFolderLayout[guildId] = value;
				}
				await this.plugin.saveSettings();
			});
		});
	}

	private async setPollingEnabled(value: boolean): Promise<void> {
		this.plugin.settings.enabled = value;
		await this.plugin.saveSettings();
		if (value || this.plugin.settings.autoCreateFromTracker) {
			this.plugin.startPolling();
		} else {
			this.plugin.stopPolling();
		}
	}

	private async setPollInterval(value: number): Promise<void> {
		this.plugin.settings.pollInterval = value;
		await this.plugin.saveSettings();
		if (this.plugin.settings.enabled) {
			this.plugin.stopPolling();
			this.plugin.startPolling();
		}
	}

	private async setSourceOfTruth(value: boolean): Promise<void> {
		this.plugin.settings.obsidianSourceOfTruth = value;
		this.plugin.sceneMetadataSyncCache.clear();
		await this.plugin.saveSettings();
	}

	private mountApiKeySetting(setting: Setting): void {
		if (typeof SecretComponent === 'function' && this.app.secretStorage) {
			setting.addComponent((el) => {
				const field = new SecretComponent(this.app, el);
				const current = this.plugin.settings.apiKey || '';
				if (current) field.setValue(current);
				field.onChange((value) => {
					void this.applyApiKeySecret(value ?? '', true);
				});
				return field;
			});
			return;
		}
		setting.addText(text => {
			text.setPlaceholder('Paste your API key')
				.setValue(this.plugin.settings.apiKey || '');
			text.inputEl.setAttr('type', 'password');
			text.onChange(value => void this.applyApiKeySecret(value, false));
		});
	}

	private async applyApiKeySecret(secretId: string, refresh: boolean): Promise<void> {
		const nextId = (secretId || '').trim();
		if (nextId === (this.plugin.settings.apiKey || '').trim()) return;
		const previousToken = this.plugin.getApiKey();
		this.plugin.settings.apiKey = nextId;
		const nextToken = this.plugin.getApiKey();
		if (nextToken !== previousToken) {
			this.plugin.settings.cachedUserId = '';
		}
		await this.plugin.saveSettings();
		if (!nextToken) {
			this.plugin.syncTrackerLiveConnection();
			if (refresh) this.refreshSettingsView();
			return;
		}
		const userId = await this.plugin.getUserIdFromApiKey();
		if (userId) {
			new Notice(`User ID detected: ${userId}`);
			await this.plugin.syncMuses();
			this.plugin.syncTrackerLiveConnection();
			if (this.plugin.settings.enabled) {
				this.plugin.stopPolling();
				this.plugin.startPolling();
			}
		} else {
			new Notice('Failed to get user ID from API key. Please check your API key.');
		}
		if (refresh) this.refreshSettingsView();
	}
}

