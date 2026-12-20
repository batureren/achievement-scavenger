import { useState, useEffect, useRef, useMemo } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import QRCode from "react-qr-code";
import { open } from "@tauri-apps/plugin-shell";
import toast, { Toaster } from "react-hot-toast";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import "./css/style.css";
import { renderMarkdown } from "./utils";
import { useUnlockSound } from "./components/UseUnlockSound";
import { ConfirmDialog } from "./components/ConfirmDialog";
import { PsnReauthModal } from "./components/PsnReauthModal";
import { MenuBar } from "./components/MenuBar";
import { SetupScreen } from "./components/SetupScreen";
import { LibraryDashboard } from "./components/LibraryDashboard";
import { AchievementCard } from "./components/AchievementCard";
import { ChecklistsPanel } from "./components/ChecklistsPanel";
import { GameLinkModal } from "./components/GameLinkModal";
import { PlatformIcon, GitHubIcon } from "./components/Icons";
import { CloudSyncModal } from "./components/CloudSyncModal";
import { BackupModal } from "./components/BackupModal";
import { CompletionStatCard, CompletionRatingEditor, parseCompletionRating, hasCompletionRating } from "./components/CompletionRating";
import { SteamSetsStatCard } from "./components/SteamSetsStatCard";
import { loadSteamSchema, steamGroupLabel, hideUnearnableSteamAchievements } from "./steamSchema";
import { SyncConfig } from "./types";

import {
  AppSettings, MergedAchievement, UserLink, CommunityLink,
  LocalEdit, OverlayStyle, GameHistory, Theme,
  SortOrder, LibrarySortOrder, LibraryFilter, FilterType,
  CustomChecklist, GameLink, CustomGuide, GameChecklists, CompletionRating, SteamAchievementGroup
} from "./types";
import { GuidedModePanel } from "./components/GuidedModePanel";
import { BUILTIN_THEMES, STEAM_LANG_MAP, THEMES_URL, GITHUB_DB_BASE_URL, resolveKnownCodename } from "./constants";
import { useTranslation } from "react-i18next";
import {
  safeParseJSON, safeParseTracked, applyTheme, unwrapXboxData, renderHintWithLinks, getYouTubeEmbedUrl
} from "./utils";
import deepEqual from "fast-deep-equal";
const EMPTY_LOCAL_EDIT = {};
const PR_NOTICE_SECONDS = 20;

function App() {
  const [appState, setAppState] = useState<"LOADING" | "SETUP" | "WAITING" | "PLAYING">("LOADING");

  const [settings, setSettings] = useState<AppSettings>({
    alwaysOnTop: false, themeId: "default", hiddenHints: {}, soundEnabled: true,
    opacity: 1.0, gameSortOrders: {}, lastSelectedTab: "", windowWidth: 1200,
    windowHeight: 800, language: "en", enableTransparency: true, runOnStartup: false, discordRPCEnabled: true, minimizeToTray: false, autoScreenshots: true, toggleShortcut: "CommandOrControl+Shift+T",
    disabledCommunityDbGames: {}
  });

  const handleChangeShortcut = async (newShortcut: string) => {
    const oldShortcut = settingsRef.current.toggleShortcut !== undefined ? settingsRef.current.toggleShortcut : "CommandOrControl+Shift+T";
    if (oldShortcut === newShortcut) return;

    try {
      await invoke("update_toggle_shortcut", { oldShortcut, newShortcut });
      saveSettings({ ...settingsRef.current, toggleShortcut: newShortcut });
    } catch (e) {
    }
  };

  const { t, i18n } = useTranslation();
  const [apiKey, setApiKey] = useState<string>("");
  const [raCreds, setRaCreds] = useState<{ user: string; key: string }>({ user: "", key: "" });
  const [xboxCreds, setXboxCreds] = useState<{ apiKey: string; xuid: string; gamertag: string }>({ apiKey: "", xuid: "", gamertag: "" });
  const [psnCreds, setPsnCreds] = useState<{ accessToken: string; accountId: string; npsso: string; refreshToken?: string; expiresAt?: number }>({ accessToken: "", accountId: "", npsso: "" });

  const [gameName, setGameName] = useState("Loading...");
  const [isEditingGameName, setIsEditingGameName] = useState(false);
  const [gameNameInput, setGameNameInput] = useState("");
  const [achievements, setAchievements] = useState<MergedAchievement[]>([]);
  const [isProfilePrivate, setIsProfilePrivate] = useState(false);
  const [psnAuthError, setPsnAuthError] = useState(false);
  const [showPsnReauthModal, setShowPsnReauthModal] = useState(false);

  const showPsnExpiredToast = () => {
    toast.error(
      (tObj) => (
        <span
          onClick={() => { toast.dismiss(tObj.id); setShowPsnReauthModal(true); }}
          style={{ cursor: "pointer" }}
        >
          Your PSN session has expired. Click here to reconnect.
        </span>
      ),
      { id: "psn-auth-error", duration: 8000 }
    );
  };

  const [filter, setFilter] = useState<FilterType>("ALL");
  const [selectedChapter, setSelectedChapter] = useState<string>("ALL");
  const [selectedSteamGroup, setSelectedSteamGroup] = useState<string>("ALL");
  const [selectedSetFilter, setSelectedSetFilter] = useState<string>("ALL");
  const [searchQuery, setSearchQuery] = useState("");
  const [sortOrder, setSortOrder] = useState<SortOrder>("DEFAULT");

  const [innerTab, setInnerTab] = useState<"ACHIEVEMENTS" | "CHECKLISTS" | "GUIDE">("ACHIEVEMENTS");
  const [allChecklists, setAllChecklists] = useState<Record<string, GameChecklists>>({});
  const [allGuides, setAllGuides] = useState<Record<string, CustomGuide>>({});
  const [checklistProgress, setChecklistProgress] = useState<Record<string, Record<string, Record<string, boolean>>>>({});
  const checklistProgressRef = useRef(checklistProgress);
  checklistProgressRef.current = checklistProgress;

  useEffect(() => {
    const blockReload = (e: KeyboardEvent) => {
      if (e.key === "F5" || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "r")) {
        e.preventDefault();
      }
    };
    window.addEventListener("keydown", blockReload);
    return () => window.removeEventListener("keydown", blockReload);
  }, []);

  useEffect(() => {
    if (appState === "LOADING" || appState === "SETUP") return;
    const BACKUP_INTERVAL_MS = 5 * 60 * 1000;
    const id = window.setInterval(() => {
      invoke("create_backup_now").catch(console.error);
    }, BACKUP_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [appState]);

  useEffect(() => {
    const appId = selectedAppIdRef.current;
    if (!appId || appState === "LOADING" || appState === "SETUP") return;
    const updated = {
      ...settingsRef.current,
      gameSortOrders: { ...settingsRef.current.gameSortOrders, [appId]: sortOrder },
    };
    saveSettings(updated);
  }, [sortOrder]);

  useEffect(() => {
    const unlisten = listen<string>("mobile_action", (event) => {
      const data = safeParseJSON(event.payload, null);
      if (data?.action === "SET_GUIDE_PROGRESS" && data.blockId) {
        setAllGuides(prev => {
          const appId = selectedAppIdRef.current;
          const safeGuide = prev[appId];
          if (!safeGuide) return prev;

          const updated = { ...safeGuide, currentProgressBlockId: data.blockId };
          invoke("save_game_guides", { appId, data: JSON.stringify(updated) }).catch(console.error);
          return { ...prev, [appId]: updated };
        });
      } else if (data?.action === "TOGGLE_CHECKLIST_ITEM" && data.checklistId && data.itemId) {
        handleToggleChecklistItem(data.checklistId, data.itemId);
      } else if (data?.action === "TOGGLE_TRACK" && data.apiname) {
        setTrackedData(prev => {
          const appId = selectedAppIdRef.current;
          if (!appId) return prev;
          const safePrev = (prev && typeof prev === "object" && !Array.isArray(prev)) ? prev : {};
          const gameTracked: string[] = Array.isArray(safePrev[appId]) ? safePrev[appId] : [];
          const isCurrentlyTracked = gameTracked.includes(data.apiname);
          const updatedGameTracked = isCurrentlyTracked ? gameTracked.filter((id: string) => id !== data.apiname) : [...gameTracked, data.apiname];
          const newState = { ...safePrev, [appId]: updatedGameTracked };
          invoke("save_game_tracked", { appId, data: JSON.stringify(updatedGameTracked) }).catch(console.error);
          return newState;
        });
      }
    });

    return () => { unlisten.then(fn => fn()); };
  }, []);

  const handleToggleChecklistItem = (checklistId: string, itemId: string) => {
    const gameProgress = { ...(checklistProgressRef.current[selectedAppId] || {}) };
    if (!gameProgress[checklistId]) gameProgress[checklistId] = {};
    gameProgress[checklistId][itemId] = !gameProgress[checklistId][itemId];

    const updatedProgress = { ...checklistProgressRef.current, [selectedAppId]: gameProgress };
    setChecklistProgress(updatedProgress);
    invoke("save_game_checklist_progress", { appId: selectedAppId, data: JSON.stringify(gameProgress) }).catch(console.error);

    setAllChecklists(prev => {
      const gameData = prev[selectedAppId];
      if (!gameData) return prev;
      return {
        ...prev,
        [selectedAppId]: {
          ...gameData,
          collections: gameData.collections.map(col => ({
            ...col,
            checklists: col.checklists.map(c => c.id === checklistId ? {
              ...c, items: c.items.map(i => i.id === itemId ? { ...i, completed: !i.completed } : i)
            } : c)
          }))
        }
      };
    });
  };

  const handleSetGuideProgress = (blockId: string) => {
    setAllGuides(prev => {
      const safeGuide = prev[selectedAppId];
      if (!safeGuide) return prev;
      const updated = { ...safeGuide, currentProgressBlockId: blockId };
      invoke("save_game_guides", { appId: selectedAppId, data: JSON.stringify(updated) }).catch(console.error);
      return { ...prev, [selectedAppId]: updated };
    });
  };

  const [guidedMode, setGuidedMode] = useState(false);
  const [isMiniMode, setIsMiniMode] = useState(false);
  const [miniTab, setMiniTab] = useState<"ACH" | "CL" | "GUIDE">("ACH");
  const [miniAchTab, setMiniAchTab] = useState<"LOCKED" | "TRACKED">("TRACKED");
  const [expandedMiniVideoId, setExpandedMiniVideoId] = useState<string | null>(null);
  const [sessionUnlocks, setSessionUnlocks] = useState<{ time: string; ach: MergedAchievement }[]>([]);
  const [librarySort, setLibrarySort] = useState<LibrarySortOrder>("LAST_PLAYED");
  const [libraryFilter, setLibraryFilter] = useState<LibraryFilter>("ALL");
  const [librarySearch, setLibrarySearch] = useState("");
  const [missableAlertDismissed, setMissableAlertDismissed] = useState(false);

  const [runningAppIds, setRunningAppIds] = useState<string[]>([]);
  const [selectedAppId, setSelectedAppId] = useState<string>("");
  const [pendingAchievementAnchor, setPendingAchievementAnchor] = useState<string | null>(null);
  const isSelectedGameRA = selectedAppId.startsWith("RA_");
  const isSelectedGameXbox = selectedAppId.startsWith("XBOX_");
  const isSelectedGamePSN = selectedAppId.startsWith("PSN_");

  const [userLinks, setUserLinks] = useState<UserLink[]>([]);
  const [linkTitle, setLinkTitle] = useState("");
  const [linkUrl, setLinkUrl] = useState("");

  const [newChapterInput, setNewChapterInput] = useState("");
  const [editingChapterIndex, setEditingChapterIndex] = useState<number | null>(null);
  const [editingChapterValue, setEditingChapterValue] = useState("");
  const [dbFileExists, setDbFileExists] = useState<Record<string, boolean>>({});
  const [prNotice, setPrNotice] = useState<{ mode: "edit" | "new"; url: string } | null>(null);
  const [prNoticeSeconds, setPrNoticeSeconds] = useState(5);
  const [allLocalChapters, setAllLocalChapters] = useState<Record<string, string[]>>({});

  const [trackedData, setTrackedData] = useState<Record<string, string[]>>({});
  const [editMode, setEditMode] = useState(false);
  const [communityLinks, setCommunityLinks] = useState<CommunityLink[]>([]);
  const [hasCommunityDb, setHasCommunityDb] = useState<boolean | null>(null);
  const [allLocalEdits, setAllLocalEdits] = useState<Record<string, Record<string, LocalEdit>>>({});
  const [themes, setThemes] = useState<Theme[]>(BUILTIN_THEMES);
  const [gameHistory, setGameHistory] = useState<Record<string, GameHistory>>({});
  const [pendingRemoveGame, setPendingRemoveGame] = useState<GameHistory | null>(null);

  const allLocalEditsRef = useRef<Record<string, Record<string, LocalEdit>>>({});
  const settingsRef = useRef<AppSettings>({ alwaysOnTop: false, themeId: "default", hiddenHints: {}, soundEnabled: true, opacity: 1.0, gameSortOrders: {}, lastSelectedTab: "", windowWidth: 1200, windowHeight: 800, isMiniMode: false, language: "en", discordRPCEnabled: true, disabledCommunityDbGames: {} });
  const apiKeyRef = useRef<string>("");
  const raCredsRef = useRef<{ user: string; key: string }>({ user: "", key: "" });
  const xboxCredsRef = useRef<{ apiKey: string; xuid: string; gamertag: string }>({ apiKey: "", xuid: "", gamertag: "" });
  const psnCredsRef = useRef<{ accessToken: string; accountId: string; npsso: string; refreshToken?: string; expiresAt?: number }>({ accessToken: "", accountId: "", npsso: "" });
  const selectedAppIdRef = useRef<string>("");
  const prevRunningAppIdsRef = useRef<string[]>([]);
  const gameNameRef = useRef<string>("Unknown Game");

  const achievementsCacheRef = useRef<Record<string, MergedAchievement[]>>({});
  const schemaCacheRef = useRef<Record<string, any[]>>({});
  const percentagesCacheRef = useRef<Record<string, Map<string, number>>>({});
  const steamGroupsCacheRef = useRef<Record<string, SteamAchievementGroup[]>>({});
  const communityDbCacheRef = useRef<Record<string, { db: any[], links: CommunityLink[], chapters: string[], checklists?: CustomChecklist[], gameName?: string, completion?: CompletionRating }>>({});

  const lastNetworkFetchRef = useRef<number>(0);
  const prevUnlockedRef = useRef<Record<string, Set<string>>>({});

  const lastRaPollTimeRef = useRef<number>(0);
  const lastSteamStatusPollRef = useRef<number>(0);
  const tickInFlightRef = useRef<boolean>(false);
  const pendingTickRef = useRef<boolean>(false);
  const tickRef = useRef<(options?: { forceTabSwitch?: boolean }) => Promise<void>>(async () => {});
  const cachedRunningAppIdsRef = useRef<string[]>([]);
  const cachedSteamIdRef = useRef<string>("");
  const activeRaIdsRef = useRef<Set<string>>(new Set());
  const lastXboxPollTimeRef = useRef<number>(0);
  const lastXboxNetworkFetchRef = useRef<number>(0);
  const activeXboxIdRef = useRef<string | null>(null);
  const lastPsnPollTimeRef = useRef<number>(0);
  const activePsnIdRef = useRef<string | null>(null);
  const psnAuthErrorRef = useRef<boolean>(false);
  const gameHistoryRef = useRef<Record<string, GameHistory>>({});

  const tabsBarRef = useRef<HTMLDivElement>(null);
  const [tabsCanScrollLeft, setTabsCanScrollLeft] = useState(false);
  const [tabsCanScrollRight, setTabsCanScrollRight] = useState(false);

  const [gameLinks, setGameLinks] = useState<Record<string, GameLink>>({});
  const gameLinksRef = useRef<Record<string, GameLink>>({});
  gameLinksRef.current = gameLinks;
  const lastCompanionPayloadRef = useRef<any>(null);

  const [linkModalForAppId, setLinkModalForAppId] = useState<string | null>(null);
  const [groupFetchTick, setGroupFetchTick] = useState(0);

  const [isCloudSyncOpen, setIsCloudSyncOpen] = useState(false);
  const [isBackupModalOpen, setIsBackupModalOpen] = useState(false);
  const [syncConfig, setSyncConfig] = useState<SyncConfig>({ githubToken: "", gistId: "", lastSync: 0 });

  const [companionUrl, setCompanionUrl] = useState<string>("");
  const [isCompanionOpen, setIsCompanionOpen] = useState(false);
  const [isCompanionModalOpen, setIsCompanionModalOpen] = useState(false);

  const isCommunityDbDisabled = !!settings.disabledCommunityDbGames?.[selectedAppId];
  const ratingTargetAppId = selectedSetFilter === "ALL" ? selectedAppId : selectedSetFilter;
  const communityCompletion = useMemo(() => {
    if (!ratingTargetAppId || settings.disabledCommunityDbGames?.[ratingTargetAppId]) return undefined;
    return communityDbCacheRef.current[ratingTargetAppId]?.completion;
  }, [ratingTargetAppId, hasCommunityDb, communityLinks, groupFetchTick, settings.disabledCommunityDbGames]);
  const localCompletion = ratingTargetAppId ? settings.completionRatings?.[ratingTargetAppId] : undefined;
  const displayCompletion = localCompletion ?? communityCompletion;

  const handleSetCompletionRating = (next: CompletionRating | null) => {
    if (!ratingTargetAppId) return;
    const ratings = { ...(settingsRef.current.completionRatings || {}) };
    if (next === null) delete ratings[ratingTargetAppId];
    else ratings[ratingTargetAppId] = next;
    saveSettings({ ...settingsRef.current, completionRatings: ratings });
  };

  const handleToggleCommunityDb = () => {
    if (!selectedAppId) return;
    const currentDisabled = !!settingsRef.current.disabledCommunityDbGames?.[selectedAppId];
    const newDisabled = !currentDisabled;

    const updated = {
      ...settingsRef.current,
      disabledCommunityDbGames: {
        ...(settingsRef.current.disabledCommunityDbGames || {}),
        [selectedAppId]: newDisabled
      }
    };
    saveSettings(updated);

    if (newDisabled) {
      toast("Community database disabled for this game.", { icon: "🚫" });
    } else {
      toast.success("Community database enabled for this game!");
    }

    lastNetworkFetchRef.current = 0;
    lastXboxNetworkFetchRef.current = 0;
    tickRef.current({ forceTabSwitch: true });
  };

  const handleStartCompanion = async (silent = false) => {
    try {
      const url = await invoke<string>("start_companion_server");
      setCompanionUrl(url);
      setIsCompanionOpen(true);
      if (!silent) setIsCompanionModalOpen(true);
    } catch (e) {
      console.error("Failed to start server", e);
      if (!silent) toast.error(t("companion.toast_start_failed"));
    }
  };

  const handleStopCompanion = async () => {
    try {
      await invoke("stop_companion_server");
      setIsCompanionOpen(false);
      setCompanionUrl("");
      toast.success(t("companion.toast_stopped"));
    } catch (e) {
      console.error("Failed to stop server", e);
      toast.error("Failed to stop server. (Ensure stop_companion_server is implemented in Rust)");
    }
  };

  const handleOpenCompanionModal = () => {
    setIsCompanionModalOpen(true);
  };

  const handleSaveGameName = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const trimmed = gameNameInput.trim();
    if (!trimmed || !selectedAppId) return;

    setGameName(trimmed);
    gameNameRef.current = trimmed;
    setIsEditingGameName(false);

    setGameHistory(prev => {
      const existing = prev[selectedAppId];
      if (!existing) return prev;
      const updated = {
        ...prev,
        [selectedAppId]: {
          ...existing,
          name: trimmed,
          customName: trimmed
        }
      };
      invoke("save_history", { data: JSON.stringify(updated) }).catch(console.error);
      return updated;
    });

    toast.success("Game name updated!");
  };

  const linkForAppId = (appId: string): GameLink | null =>
    Object.values(gameLinksRef.current).find(l => l.appIds.includes(appId)) || null;

  const getGroupAppIds = (appId: string): string[] =>
    linkForAppId(appId)?.appIds ?? [appId];

  const getGroupKey = (appId: string): string =>
    linkForAppId(appId)?.id ?? appId;

  const saveGameLinks = async (updated: Record<string, GameLink>) => {
    setGameLinks(updated);
    gameLinksRef.current = updated;
    await invoke("save_game_links", { data: JSON.stringify(updated) }).catch(console.error);
  };

  const mergeCommunityChecklists = (appId: string, communityChecklists: any[]) => {
    if (!communityChecklists || communityChecklists.length === 0) return;

    setAllChecklists(prev => {
      const existingData = prev[appId];
      if (!existingData) return prev;

      const activeColId = existingData.activeCollectionId || existingData.collections[0]?.id;
      if (!activeColId) return prev;

      let changed = false;
      const newCols = existingData.collections.map(col => {
        if (col.id !== activeColId) return col;

        const newLists = col.checklists.map(localList => {
          const cList = communityChecklists.find((c: any) => c.id === localList.id);
          if (!cList) return localList;

          let listChanged = false;
          const newItems = [...localList.items];

          for (const cItem of cList.items || []) {
            if (!newItems.some(i => i.id === cItem.id)) {
              newItems.push({ ...cItem, completed: false });
              listChanged = true;
            }
          }
          if (listChanged) { changed = true; return { ...localList, items: newItems }; }
          return localList;
        });

        for (const cList of communityChecklists) {
          if (!newLists.some(l => l.id === cList.id)) {
            newLists.push({
              ...cList,
              items: (cList.items || []).map((item: any) => ({ ...item, completed: false }))
            });
            changed = true;
          }
        }

        return { ...col, checklists: newLists };
      });

      if (changed) {
        const updated = { ...prev, [appId]: { ...existingData, collections: newCols } };
        invoke("save_game_checklists", { appId, data: JSON.stringify(updated[appId]) }).catch(console.error);
        return updated;
      }
      return prev;
    });
  };

  const handleRefreshCommunityDb = async () => {
    const appId = selectedAppIdRef.current;
    if (!appId) return;

    const toastId = toast.loading("Checking for database updates...");
    try {
      const dbUrl = `${GITHUB_DB_BASE_URL}/${appId}.json?t=${Date.now()}`;
      const dbRes = await fetch(dbUrl);

      if (!dbRes.ok) {
        toast.error("Failed to fetch database.", { id: toastId });
        return;
      }

      const communityData = await dbRes.json();
      let cDb = [], cLinks = [], cChapters = [], cChecklists = [];
      let cGameName: string | undefined = undefined;

      if (Array.isArray(communityData)) {
        cDb = communityData;
      } else {
        cDb = Array.isArray(communityData.achievements) ? communityData.achievements : [];
        cLinks = Array.isArray(communityData.links) ? communityData.links.map((l: any) =>
          typeof l === "string" ? { title: "Community Link", url: l } : l
        ) : [];
        cChapters = Array.isArray(communityData.chapters) ? communityData.chapters : [];
        cChecklists = Array.isArray(communityData.checklists) ? communityData.checklists : [];
        if (communityData.gameName && typeof communityData.gameName === "string") {
          cGameName = communityData.gameName.trim();
        }
      }

      const newCacheData = { db: cDb, links: cLinks, chapters: cChapters, checklists: cChecklists, gameName: cGameName, completion: parseCompletionRating(communityData) };
      const oldCacheData = communityDbCacheRef.current[appId];

      if (deepEqual(newCacheData, oldCacheData)) {
        toast.success("Database is already up to date.", { id: toastId });
        return;
      }

      communityDbCacheRef.current[appId] = newCacheData;
      setHasCommunityDb(cDb.length > 0);
      setCommunityLinks(cLinks);

      if (cGameName && !gameHistoryRef.current[appId]?.customName) {
        setGameName(cGameName);
        gameNameRef.current = cGameName;
        setGameHistory(prev => {
          if (!prev[appId] || prev[appId].name === cGameName) return prev;
          const updated = { ...prev, [appId]: { ...prev[appId], name: cGameName } };
          invoke("save_history", { data: JSON.stringify(updated) }).catch(console.error);
          return updated;
        });
      }

      if (cChecklists.length > 0) {
        mergeCommunityChecklists(appId, cChecklists);
      }

      tickRef.current({ forceTabSwitch: true });

      toast.success("Database updated!", { id: toastId });
    } catch (e) {
      toast.error("Error checking for updates.", { id: toastId });
    }
  };

  const handleCreateGameLink = (appIdA: string, appIdB: string) => {
    const linkA = linkForAppId(appIdA);
    const linkB = linkForAppId(appIdB);
    let updated: Record<string, GameLink>;

    if (linkA && linkB) {
      if (linkA.id === linkB.id) return;
      const mergedIds = Array.from(new Set([...linkA.appIds, ...linkB.appIds]));
      updated = { ...gameLinksRef.current, [linkA.id]: { ...linkA, appIds: mergedIds } };
      delete updated[linkB.id];
    } else if (linkA) {
      updated = { ...gameLinksRef.current, [linkA.id]: { ...linkA, appIds: linkA.appIds.includes(appIdB) ? linkA.appIds : [...linkA.appIds, appIdB] } };
    } else if (linkB) {
      updated = { ...gameLinksRef.current, [linkB.id]: { ...linkB, appIds: linkB.appIds.includes(appIdA) ? linkB.appIds : [...linkB.appIds, appIdA] } };
    } else {
      const id = `link_${Date.now()}`;
      updated = { ...gameLinksRef.current, [id]: { id, appIds: [appIdA, appIdB] } };
    }
    saveGameLinks(updated);
    toast.success(t("link.toast_linked"));
  };

  const handleUnlinkGame = (appId: string) => {
    const link = linkForAppId(appId);
    if (!link) return;
    const remainingIds = link.appIds.filter(id => id !== appId);
    const updated = { ...gameLinksRef.current };
    if (remainingIds.length <= 1) {
      delete updated[link.id];
    } else {
      updated[link.id] = { ...link, appIds: remainingIds };
    }
    saveGameLinks(updated);
  };

  const updateTabsScrollState = () => {
    const el = tabsBarRef.current;
    if (!el) return;
    setTabsCanScrollLeft(el.scrollLeft > 4);
    setTabsCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  };

  const scrollTabsBy = (dir: -1 | 1) => {
    const el = tabsBarRef.current;
    if (!el) return;
    el.scrollBy({ left: dir * 200, behavior: "smooth" });
  };

  useEffect(() => {
    const el = tabsBarRef.current;
    if (!el) return;
    updateTabsScrollState();
    const ro = new ResizeObserver(updateTabsScrollState);
    ro.observe(el);
    return () => ro.disconnect();
  }, [gameHistory, isMiniMode]);

  useEffect(() => {
    const el = tabsBarRef.current;
    if (!el || !selectedAppId) return;
    const activeTab = el.querySelector(".game-tab-wrapper.active") as HTMLElement | null;
    activeTab?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
  }, [selectedAppId]);

  useEffect(() => {
    gameHistoryRef.current = gameHistory;
  }, [gameHistory]);

  const [statsOpen, setStatsOpen] = useState(true);
  const [linksOpen, setLinksOpen] = useState(false);

  const handleSetWindowMode = async (mode: "WINDOWED" | "BORDERLESS" | "FULLSCREEN") => {
    try {
      await invoke("set_window_mode", { mode });
      saveSettings({ ...settingsRef.current, windowMode: mode });
    } catch (e) {
      console.error(e);
    }
  };

  const handleOpenScreenshots = () => { invoke("open_screenshots_folder").catch(console.error); };

  const playUnlockSound = useUnlockSound(settings.soundEnabled);

  const handleChangeUiScale = (scale: number) => {
    setSettings(prev => ({ ...prev, uiScale: scale }));
    settingsRef.current.uiScale = scale;
    document.documentElement.style.setProperty("--ui-scale", scale.toString());
  };
  const handleSaveUiScale = () => { saveSettings({ ...settingsRef.current, uiScale: settings.uiScale }); };

  useEffect(() => {
    if (appState === "LOADING" || appState === "SETUP") return;
    const shortcut = settings.toggleShortcut !== undefined ? settings.toggleShortcut : "CommandOrControl+Shift+T";
    invoke("update_toggle_shortcut", { oldShortcut: "", newShortcut: shortcut }).catch(console.error);
    let debounceTimer: number | undefined;

    const saveState = async () => {
      if (settingsRef.current.isMiniMode) return;
      try {
        const stateStr = await invoke<string>("get_window_state");
        const state = JSON.parse(stateStr);
        if (state.width > 100 && state.height > 100) {
          const updated = {
            ...settingsRef.current,
            windowWidth: state.width,
            windowHeight: state.height,
            windowX: state.x,
            windowY: state.y,
            isMaximized: state.isMaximized
          };
          saveSettings(updated);
        }
      } catch (e) {}
    };

    const handleEvent = () => {
      if (debounceTimer) window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(saveState, 400);
    };

    let unlistenResize: any, unlistenMove: any;

    getCurrentWebviewWindow().onResized(handleEvent).then(f => unlistenResize = f);
    getCurrentWebviewWindow().onMoved(handleEvent).then(f => unlistenMove = f);
    window.addEventListener("resize", handleEvent);

    return () => {
      window.removeEventListener("resize", handleEvent);
      if (debounceTimer) window.clearTimeout(debounceTimer);
      if (unlistenResize) unlistenResize();
      if (unlistenMove) unlistenMove();
    };
  }, [appState]);

  useEffect(() => {
    async function init() {
      let allThemes: Theme[] = BUILTIN_THEMES;
      try {
        const res = await fetch(THEMES_URL);
        if (res.ok) {
          const remote = await res.json();
          if (Array.isArray(remote) && remote.length > 0) {
            allThemes = remote;
            setThemes(remote);
          }
        }
      } catch { }

      try {
        const settingsStr = await invoke<string>("load_settings");
        const savedSettings: AppSettings = { ...settingsRef.current, ...safeParseJSON(settingsStr, {}) };
        if (savedSettings.uiScale === undefined) savedSettings.uiScale = 1.0;
        if (!savedSettings.disabledCommunityDbGames) savedSettings.disabledCommunityDbGames = {};

        settingsRef.current = savedSettings;
        setSettings(savedSettings);
        applyTheme(allThemes.find(t => t.id === savedSettings.themeId) || BUILTIN_THEMES[0]);
        document.documentElement.style.setProperty("--ui-scale", savedSettings.uiScale.toString());
        const loadedLang = savedSettings.language || "en";
        document.documentElement.lang = loadedLang;
        i18n.changeLanguage(loadedLang);
        setIsMiniMode(savedSettings.isMiniMode || false);

        if (savedSettings.isMiniMode) {
          await invoke("set_custom_window_size", { width: 380.0, height: 500.0 }).catch(() => {});
        } else {
          if (savedSettings.windowWidth && savedSettings.windowHeight && savedSettings.windowX !== undefined && savedSettings.windowY !== undefined) {
             await invoke("set_window_state", {
               x: savedSettings.windowX,
               y: savedSettings.windowY,
               width: savedSettings.windowWidth,
               height: savedSettings.windowHeight,
               isMaximized: savedSettings.isMaximized || false
             }).catch(() => {});
          } else if (savedSettings.windowWidth && savedSettings.windowHeight) {
             await invoke("set_custom_window_size", { width: savedSettings.windowWidth, height: savedSettings.windowHeight }).catch(() => {});
          }
        }

        if (savedSettings.alwaysOnTop) await invoke("set_always_on_top", { value: true }).catch(() => {});
        if (savedSettings.opacity !== undefined && savedSettings.opacity !== 1.0) await invoke("set_window_opacity", { opacity: savedSettings.opacity }).catch(() => {});

        const savedKey = await invoke<string>("load_api_key");
        const savedRa = await invoke<string>("load_ra_credentials");
        const savedXbox = await invoke<string>("load_xbox_credentials");
        const savedPsn = await invoke<string>("load_psn_credentials");

        const rawRa = safeParseJSON(savedRa, {});
        const parsedRa = { user: rawRa.user || "", key: rawRa.key || "" };

        const rawXbox = safeParseJSON(savedXbox, {});
        const parsedXbox = { apiKey: rawXbox.apiKey || "", xuid: rawXbox.xuid || "", gamertag: rawXbox.gamertag || "" };

        setApiKey(savedKey);
        apiKeyRef.current = savedKey;
        setRaCreds(parsedRa);
        raCredsRef.current = parsedRa;
        setXboxCreds(parsedXbox);
        xboxCredsRef.current = parsedXbox;

        const rawPsn = safeParseJSON(savedPsn, {});
        const parsedPsn = {
          accessToken: rawPsn.accessToken || "",
          accountId: rawPsn.accountId || "",
          npsso: rawPsn.npsso || "",
          refreshToken: rawPsn.refreshToken || undefined,
          expiresAt: rawPsn.expiresAt || undefined,
        };
        setPsnCreds(parsedPsn);
        psnCredsRef.current = parsedPsn;

        if ((savedKey && savedKey.length > 0) || (parsedRa.user && parsedRa.key) || (parsedXbox.apiKey && parsedXbox.xuid) || (parsedPsn.accessToken && parsedPsn.accountId)) {
          setAppState("WAITING");
        } else {
          setAppState("SETUP");
          return;
        }

        try {
          const isAutostart = await invoke<boolean>("plugin:autostart|is_enabled");
          savedSettings.runOnStartup = isAutostart;
        } catch(e) {}

        const syncStr = await invoke<string>("load_sync_config").catch(() => "{}");
        const parsedSync = safeParseJSON(syncStr, { githubToken: "", gistId: "", lastSync: 0 });
        setSyncConfig(parsedSync);

        const historyStr = await invoke<string>("load_history");
        const parsedHistory = safeParseJSON(historyStr, {});
        Object.keys(parsedHistory).forEach(id => {
          const g = parsedHistory[id];
          if (g && !g.customName) {
            const known = resolveKnownCodename(id) || resolveKnownCodename(g.name);
            if (known) {
              parsedHistory[id] = { ...g, name: known };
            }
          }
        });
        setGameHistory(parsedHistory);

        const linksStr = await invoke<string>("load_user_links"); setUserLinks(Array.isArray(safeParseJSON(linksStr, [])) ? safeParseJSON(linksStr, []) : []);
        const trackedStr = await invoke<string>("load_tracked"); setTrackedData(safeParseTracked(trackedStr));
        const chaptersStr = await invoke<string>("load_chapters"); setAllLocalChapters(safeParseJSON(chaptersStr, {}));
        const editsStr = await invoke<string>("load_local_edits");
        const editsData = safeParseJSON(editsStr, {});
        setAllLocalEdits(editsData);
        allLocalEditsRef.current = editsData;

        const gameLinksStr = await invoke<string>("load_game_links").catch(() => "{}");
        const loadedGameLinks = safeParseJSON(gameLinksStr, {});
        setGameLinks(loadedGameLinks);
        gameLinksRef.current = loadedGameLinks;

        const guidesStr = await invoke<string>("load_guides").catch(() => "{}");
        setAllGuides(safeParseJSON(guidesStr, {}));

        const checklistsStr = await invoke<string>("load_checklists").catch(() => "{}");
        const loadedChecklistsRaw = safeParseJSON(checklistsStr, {});
        const progressStr = await invoke<string>("load_checklist_progress").catch(() => "{}");
        const loadedProgress = safeParseJSON(progressStr, {});
        setChecklistProgress(loadedProgress);

        const mergedChecklists: Record<string, GameChecklists> = {};
                Object.keys(loadedChecklistsRaw).forEach(gameId => {
          const rawData = loadedChecklistsRaw[gameId];
          const gameProgress = loadedProgress[gameId] || {};
          let gameData: GameChecklists;

          if (Array.isArray(rawData)) {
            gameData = {
              appId: gameId,
              activeCollectionId: "default",
              collections: [{ id: "default", name: "My Checklists", checklists: rawData }]
            };
          } else {
            gameData = rawData;
          }

          gameData.collections = gameData.collections.map(col => ({
            ...col,
            checklists: col.checklists.map(list => ({
              ...list,
              items: list.items.map(item => ({
                ...item,
                completed: gameProgress[list.id]?.[item.id] ?? item.completed ?? false
              }))
            }))
          }));

          mergedChecklists[gameId] = gameData;
        });
        setAllChecklists(mergedChecklists);

        let initialTab = savedSettings.lastSelectedTab || "";

        try {
          if (savedKey) {
            const statusRes = await invoke<string>("get_local_steam_status");
            if (statusRes !== "NOT_LOGGED_IN") {
              const parts = statusRes.split("|||");
              const rIds = parts[0] ? parts[0].split(",").filter(id => id && id !== "0") : [];
              if (rIds.length > 0) {
                initialTab = rIds[rIds.length - 1];
                cachedRunningAppIdsRef.current = rIds;
                cachedSteamIdRef.current = parts[1] || "";
                prevRunningAppIdsRef.current = rIds;
                setRunningAppIds(rIds);
              }
            }
          }
        } catch (e) {}

        if (initialTab) {
          setSelectedAppId(initialTab);
          selectedAppIdRef.current = initialTab;
          if (initialTab !== "") setAppState("PLAYING");
        }

        if (savedSettings.windowMode && savedSettings.windowMode !== "WINDOWED") {
          await invoke("set_window_mode", { mode: savedSettings.windowMode }).catch(() => {});
        }

        if (initialTab && savedSettings.gameSortOrders?.[initialTab]) {
          setSortOrder(savedSettings.gameSortOrders[initialTab]);
        }

        if (savedSettings.companionAutoStart) {
          handleStartCompanion(true);
        }
      } catch (e) {
        setAppState("SETUP");
      }
    }
    init();
  }, []);

  const saveSettings = async (updated: AppSettings) => { settingsRef.current = updated; setSettings(updated); await invoke("save_settings", { data: JSON.stringify(updated) }).catch(console.error); };
  const handleToggleAlwaysOnTop = async () => { const newVal = !settingsRef.current.alwaysOnTop; await invoke("set_always_on_top", { value: newVal }).catch(console.error); saveSettings({ ...settingsRef.current, alwaysOnTop: newVal }); };

  const handleToggleMiniMode = async () => {
    const newVal = !isMiniMode;
    try {
      if (newVal) {
        await invoke("set_custom_window_size", { width: 380.0, height: 500.0 });
      } else {
        const w = settingsRef.current.windowWidth || 1200.0;
        const h = settingsRef.current.windowHeight || 800.0;
        await invoke("set_custom_window_size", { width: w, height: h });
      }
      setIsMiniMode(newVal);
      saveSettings({ ...settingsRef.current, isMiniMode: newVal });
    } catch (e) {}
  };

  const handleChangeLanguage = (lang: string) => {
    saveSettings({ ...settingsRef.current, language: lang });
    document.documentElement.lang = lang;
    i18n.changeLanguage(lang);

    communityDbCacheRef.current = {};
    achievementsCacheRef.current = {};
    schemaCacheRef.current = {};
    percentagesCacheRef.current = {};
    steamGroupsCacheRef.current = {};

    lastNetworkFetchRef.current = 0;
    lastXboxNetworkFetchRef.current = 0;

    setGameName("Loading...");
    gameNameRef.current = "Loading...";
    setAchievements([]);

    tickRef.current({ forceTabSwitch: true });
  };

  const handleChangeTheme = (themeId: string) => { applyTheme(themes.find(t => t.id === themeId) || BUILTIN_THEMES[0]); saveSettings({ ...settingsRef.current, themeId }); };

  const applyOverlayStyle = (style: OverlayStyle, isTransparent: boolean) => {
    const html = document.documentElement;
    const OVERLAY_CLASS_PREFIX = "overlay-";
    const TRANSPARENT_STYLES: OverlayStyle[] = ["ghost", "mmo", "neon", "tactical", "frosted"];

    const classesToRemove = Array.from(html.classList).filter(cls =>
      cls.startsWith(OVERLAY_CLASS_PREFIX) || cls === "overlay-opaque"
    );
    classesToRemove.forEach(cls => html.classList.remove(cls));

    const isLinux = navigator.userAgent.toLowerCase().includes("linux");
    const safeIsTransparent = isLinux ? false : isTransparent;

    if (style !== "default") {
      html.classList.add(`${OVERLAY_CLASS_PREFIX}${style}`);
      if (!safeIsTransparent) html.classList.add("overlay-opaque");
    }

    const needsTransparent = TRANSPARENT_STYLES.includes(style) && safeIsTransparent;
    invoke("set_window_transparent", { transparent: needsTransparent }).catch(() => {
      invoke("set_background_color", { r: 0, g: 0, b: 0, a: needsTransparent ? 0 : 255 }).catch(() => {});
    });
  };

  const handleChangeOverlayStyle = (style: OverlayStyle) => {
    saveSettings({ ...settingsRef.current, overlayStyle: style });
  };

  const handleToggleTransparency = () => {
    saveSettings({ ...settingsRef.current, enableTransparency: !(settingsRef.current.enableTransparency !== false) });
  };

  useEffect(() => {
    const style = settings.overlayStyle || "default";
    const isTrans = settings.enableTransparency !== false;
    applyOverlayStyle(style, isTrans);
  }, [settings.overlayStyle, settings.enableTransparency]);

  const handleToggleHint = (apiname: string, sourceAppId?: string) => { const appId = sourceAppId || selectedAppIdRef.current; if (!appId) return; const current = settingsRef.current.hiddenHints[appId] || []; const isHidden = current.includes(apiname); saveSettings({ ...settingsRef.current, hiddenHints: { ...settingsRef.current.hiddenHints, [appId]: isHidden ? current.filter(n => n !== apiname) : [...current, apiname] } }); };
  const handleChangeOpacity = async (opacity: number) => { setSettings(prev => ({ ...prev, opacity })); settingsRef.current.opacity = opacity; await invoke("set_window_opacity", { opacity }).catch(console.error); };
  const handleSaveOpacity = () => { saveSettings({ ...settingsRef.current, opacity: settings.opacity }); };

  useEffect(() => {
    if (appState === "LOADING" || appState === "SETUP") return;
    const tick = async (options: { forceTabSwitch?: boolean } = {}) => {
      if (tickInFlightRef.current) {
        if (options.forceTabSwitch) pendingTickRef.current = true;
        return;
      }
      tickInFlightRef.current = true;
      try {
        const key = apiKeyRef.current;
        const ra = raCredsRef.current;
        const xbox = xboxCredsRef.current;
        const psn = psnCredsRef.current;
        const now = Date.now();

        if (!key && !(ra.user && ra.key) && !(xbox.apiKey && xbox.xuid) && !(psn.accessToken && psn.accountId)) return;

        if (!options.forceTabSwitch) {
          if (ra.user && ra.key && now - lastRaPollTimeRef.current > 15000) {
            lastRaPollTimeRef.current = now;
            try {
              const recentStr = await invoke<string>("get_ra_recent_game", { user: ra.user, apiKey: ra.key, count: 10 });
              const recentArr = safeParseJSON(recentStr, []);
              if (Array.isArray(recentArr) && recentArr.length > 0) {
                const nextLiveIds = new Set<string>();
                let historyUpdated: Record<string, GameHistory> | null = null;

                for (const recentGame of recentArr) {
                  const gameIdStr = `RA_${recentGame.GameID}`;
                  const lastPlayedUTC = new Date(recentGame.LastPlayed + "Z").getTime();
                  const isLive = (Date.now() - lastPlayedUTC) < 4 * 60 * 1000;
                  if (isLive) nextLiveIds.add(gameIdStr);

                  const base: Record<string, GameHistory> = historyUpdated || gameHistoryRef.current;
                  const existing = base[gameIdStr];
                  const timeToSave = isLive ? Date.now() : lastPlayedUTC;
                  if (existing && Math.abs(existing.lastPlayed - timeToSave) < 60000 && existing.name === recentGame.Title) continue;

                  if (!existing && !isLive) continue;

                  historyUpdated = {
                    ...base,
                    [gameIdStr]: { appId: gameIdStr, name: existing?.customName || recentGame.Title, customName: existing?.customName, totalAch: existing?.totalAch || 0, unlockedAch: existing?.unlockedAch || 0, lastPlayed: timeToSave, platform: "RA" as const, pinned: existing?.pinned, completionStatus: existing?.completionStatus, rarestUnlocked: existing?.rarestUnlocked, easiestNext: existing?.easiestNext, raImageIcon: recentGame.ImageBoxArt || recentGame.ImageTitle || recentGame.ImageIcon || existing?.raImageIcon }
                  };
                }

                activeRaIdsRef.current = nextLiveIds;

                if (historyUpdated) {
                  const finalHistory = historyUpdated;
                  setGameHistory(finalHistory);
                  invoke("save_history", { data: JSON.stringify(finalHistory) }).catch(console.error);
                }
              }
            } catch (e) {}
          }

          if (xbox.apiKey && xbox.xuid && now - lastXboxPollTimeRef.current > 60000) {
            lastXboxPollTimeRef.current = now;
            try {
              const recentStr = await invoke<string>("get_xbox_recent_games", { apiKey: xbox.apiKey, xuid: xbox.xuid });
              const recentData = unwrapXboxData(safeParseJSON(recentStr, {}));
              const titles = Array.isArray(recentData.titles) ? recentData.titles : [];

              if (titles.length > 0) {
                const recentGame = titles[0];
                const gameIdStr = `XBOX_${recentGame.titleId}`;
                const lastPlayedRaw = recentGame.lastPlayed || recentGame.lastModified || recentGame.titleHistory?.lastTimePlayed;
                const lastPlayedUTC = lastPlayedRaw ? new Date(lastPlayedRaw).getTime() : Date.now();
                const isLive = (Date.now() - lastPlayedUTC) < 4 * 60 * 60 * 1000;

                if (isLive) activeXboxIdRef.current = gameIdStr; else activeXboxIdRef.current = null;

                const boxArt = recentGame.displayImage || recentGame.image || (Array.isArray(recentGame.images) ? recentGame.images[0]?.url : undefined);

                setGameHistory(prev => {
                  const existing = prev[gameIdStr];
                  const timeToSave = isLive ? Date.now() : lastPlayedUTC;
                  if (existing && Math.abs(existing.lastPlayed - timeToSave) < 60000 && existing.name === (recentGame.name || recentGame.titleName)) return prev;

                  if (!existing && !isLive) return prev;

                  const updated = { ...prev, [gameIdStr]: { appId: gameIdStr, name: existing?.customName || recentGame.name || recentGame.titleName || `Title ${recentGame.titleId}`, customName: existing?.customName, totalAch: existing?.totalAch || 0, unlockedAch: existing?.unlockedAch || 0, lastPlayed: timeToSave, platform: "XBOX" as const, pinned: existing?.pinned, completionStatus: existing?.completionStatus, rarestUnlocked: existing?.rarestUnlocked, easiestNext: existing?.easiestNext, raImageIcon: boxArt || existing?.raImageIcon } };
                  invoke("save_history", { data: JSON.stringify(updated) }).catch(console.error);
                  return updated;
                });
              }
            } catch (e) {}
          }

          if (psn.accessToken && psn.accountId && !psnAuthErrorRef.current && now - lastPsnPollTimeRef.current > 60000) {
            lastPsnPollTimeRef.current = now;
            try {
              const recentStr = await invoke<string>("get_psn_recent_games", { accessToken: psn.accessToken, accountId: psn.accountId });
              const recentData = safeParseJSON(recentStr, { trophyTitles: [] });

              if (recentData.error === "INVALID_TOKEN") {
                psnAuthErrorRef.current = true;
                setPsnAuthError(true);
                showPsnExpiredToast();
                throw new Error("PSN_AUTH_EXPIRED");
              }

              const titles = Array.isArray(recentData.trophyTitles) ? recentData.trophyTitles : [];

              if (titles.length > 0) {
                const recentGame = titles[0];
                const gameIdStr = `PSN_${recentGame.npCommunicationId}`;
                const lastPlayedUTC = recentGame.lastUpdatedDateTime ? new Date(recentGame.lastUpdatedDateTime).getTime() : Date.now();
                const isLive = (Date.now() - lastPlayedUTC) < 4 * 60 * 60 * 1000;

                if (isLive) activePsnIdRef.current = gameIdStr; else activePsnIdRef.current = null;

                setGameHistory(prev => {
                  const existing = prev[gameIdStr];
                  const timeToSave = isLive ? Date.now() : lastPlayedUTC;
                  if (existing && Math.abs(existing.lastPlayed - timeToSave) < 60000 && existing.name === recentGame.trophyTitleName) return prev;

                  if (!existing && !isLive) return prev;

                  const updated = { ...prev, [gameIdStr]: { appId: gameIdStr, name: existing?.customName || recentGame.trophyTitleName || `PSN Title`, customName: existing?.customName, totalAch: existing?.totalAch || 0, unlockedAch: existing?.unlockedAch || 0, lastPlayed: timeToSave, platform: "PSN" as const, pinned: existing?.pinned, completionStatus: existing?.completionStatus, rarestUnlocked: existing?.rarestUnlocked, easiestNext: existing?.easiestNext, raImageIcon: recentGame.trophyTitleIconUrl || existing?.raImageIcon } };
                  invoke("save_history", { data: JSON.stringify(updated) }).catch(console.error);
                  return updated;
                });
              }
            } catch (e) {}
          }

          if (key && now - lastSteamStatusPollRef.current > 3000) {
            lastSteamStatusPollRef.current = now;
            try {
              const statusRes = await invoke<string>("get_local_steam_status");
              if (statusRes !== "NOT_LOGGED_IN") {
                const parts = statusRes.split("|||");
                cachedRunningAppIdsRef.current = parts[0] ? parts[0].split(",").filter(id => id && id !== "0") : [];
                cachedSteamIdRef.current = parts[1];
              } else {
                cachedRunningAppIdsRef.current = [];
                cachedSteamIdRef.current = "";
              }
            } catch (e) {}
          }
        }

        let actualRunningAppIds = cachedRunningAppIdsRef.current;
        let steamId = cachedSteamIdRef.current;

        for (const liveRaId of activeRaIdsRef.current) {
          if (!actualRunningAppIds.includes(liveRaId)) actualRunningAppIds = [...actualRunningAppIds, liveRaId];
        }
        if (activeXboxIdRef.current && !actualRunningAppIds.includes(activeXboxIdRef.current)) actualRunningAppIds = [...actualRunningAppIds, activeXboxIdRef.current];
        if (activePsnIdRef.current && !actualRunningAppIds.includes(activePsnIdRef.current)) actualRunningAppIds = [...actualRunningAppIds, activePsnIdRef.current];

        setRunningAppIds(actualRunningAppIds);

        const prevGroupSet = new Set(prevRunningAppIdsRef.current.map(getGroupKey));
        const newlyLaunched = actualRunningAppIds.filter(id => !prevGroupSet.has(getGroupKey(id)));

        if (newlyLaunched.length > 0) {
          const newestId = newlyLaunched[newlyLaunched.length - 1];
          setSelectedAppId(newestId);
          selectedAppIdRef.current = newestId;
          setSessionUnlocks([]);
          setGameName("Loading...");
          gameNameRef.current = "Loading...";

          const consoleOrSteamLaunched = newlyLaunched.filter(id => !id.startsWith("RA_"));
          if (consoleOrSteamLaunched.length > 0) {
            setGameHistory(prev => {
              let updated = { ...prev };
              for (const id of consoleOrSteamLaunched) {
                const platform: GameHistory["platform"] = id.startsWith("XBOX_") ? "XBOX" : id.startsWith("PSN_") ? "PSN" : "STEAM";
                updated[id] = { ...updated[id], lastPlayed: Date.now(), platform };
              }
              invoke("save_history", { data: JSON.stringify(updated) }).catch(console.error);
              return updated;
            });
          }
        }

        prevRunningAppIdsRef.current = actualRunningAppIds;

        const targetAppId = selectedAppIdRef.current;
        if (!targetAppId) { if (appState !== "WAITING") setAppState("WAITING"); return; }
        if (appState !== "PLAYING") setAppState("PLAYING");

        let currentTickGameName = gameNameRef.current;
        if (currentTickGameName === "Library Dashboard" || currentTickGameName === "Loading...") {
            currentTickGameName = gameHistoryRef.current[targetAppId]?.customName || gameHistoryRef.current[targetAppId]?.name || `App ${targetAppId}`;
        }

        const isTargetRA = targetAppId.startsWith("RA_");
        const isTargetXbox = targetAppId.startsWith("XBOX_");
        const isTargetPSN = targetAppId.startsWith("PSN_");
        const currentLang = settingsRef.current.language || "en";
        const steamLang = STEAM_LANG_MAP[currentLang] || "english";

        if (isTargetPSN && psnAuthErrorRef.current) { return; }

        let schemaJustLoaded = false;
        if (!schemaCacheRef.current[targetAppId]) {
          schemaJustLoaded = true;
          try {
              if (isTargetRA) {
                  const pureId = targetAppId.replace("RA_", "");
                  const raGameStr = await invoke<string>("get_ra_achievements", { user: ra.user, apiKey: ra.key, gameId: pureId });
                  const raGame = safeParseJSON(raGameStr, {});
                  const resolvedName = gameHistoryRef.current[targetAppId]?.customName || raGame.Title || `RA Game: ${pureId}`;
                  setGameName(resolvedName); gameNameRef.current = resolvedName; currentTickGameName = resolvedName;

                  const boxArt = raGame.ImageBoxArt || raGame.ImageTitle || raGame.ImageIcon;
                  if (boxArt) {
                    setGameHistory(prev => {
                      const existing = prev[targetAppId];
                      if (existing?.raImageIcon === boxArt) return prev;
                      const updated = { ...prev, [targetAppId]: { ...existing, appId: targetAppId, raImageIcon: boxArt } };
                      invoke("save_history", { data: JSON.stringify(updated) }).catch(console.error);
                      return updated;
                    });
                  }
                  schemaCacheRef.current[targetAppId] = [{ appIdMarker: targetAppId }];
              } else if (isTargetXbox) {
                  const pureId = targetAppId.replace("XBOX_", "");
                  const xboxGameStr = await invoke<string>("get_xbox_achievements", { apiKey: xbox.apiKey, xuid: xbox.xuid, titleId: pureId });
                  const xboxData = unwrapXboxData(safeParseJSON(xboxGameStr, {}));
                  const xboxAchList = Array.isArray(xboxData.achievements) ? xboxData.achievements : [];

                  const resolvedName = gameHistoryRef.current[targetAppId]?.customName || xboxAchList[0]?.titleAssociations?.[0]?.name || `Xbox Title: ${pureId}`;
                  setGameName(resolvedName); gameNameRef.current = resolvedName; currentTickGameName = resolvedName;

                  const boxArt = xboxAchList[0]?.mediaAssets?.find((m: any) => m.type === "Icon" || m.type === "BoxArt")?.url;
                  if (boxArt) {
                    setGameHistory(prev => {
                      const existing = prev[targetAppId];
                      if (existing?.raImageIcon === boxArt) return prev;
                      const updated = { ...prev, [targetAppId]: { ...existing, appId: targetAppId, raImageIcon: boxArt } };
                      invoke("save_history", { data: JSON.stringify(updated) }).catch(console.error);
                      return updated;
                    });
                  }
                  schemaCacheRef.current[targetAppId] = [{ appIdMarker: targetAppId }];
              } else if (isTargetPSN) {
                const pureId = targetAppId.replace("PSN_", "");
                const psnDataStr = await invoke<string>("get_psn_trophies", { accessToken: psn.accessToken, accountId: psn.accountId, npCommunicationId: pureId });
                const psnData = safeParseJSON(psnDataStr, { schema: { trophies: [] }, progress: { trophies: [] } });

                if (psnData.error === "INVALID_TOKEN") {
                  psnAuthErrorRef.current = true;
                  setPsnAuthError(true);
                  showPsnExpiredToast();
                  return;
                }

                const schemaAchs = Array.isArray(psnData.schema.trophies) ? psnData.schema.trophies : [];

                const cachedName = gameHistoryRef.current[targetAppId]?.customName || gameHistoryRef.current[targetAppId]?.name;
                const resolvedName = (cachedName && cachedName !== "PSN Title")
                ? cachedName
                : (schemaAchs.length > 0 ? `PSN Title: ${pureId}` : `Unknown PSN Game`);
                setGameName(resolvedName); gameNameRef.current = resolvedName; currentTickGameName = resolvedName;
                schemaCacheRef.current[targetAppId] = [{ appIdMarker: targetAppId }];
              } else {
                  const steamData = await loadSteamSchema(targetAppId, key, steamLang, steamId);
                  schemaCacheRef.current[targetAppId] = steamData.schema;
                  percentagesCacheRef.current[targetAppId] = steamData.percentages;
                  steamGroupsCacheRef.current[targetAppId] = steamData.groups;

                  let resolvedName = gameHistoryRef.current[targetAppId]?.customName
                    || resolveKnownCodename(targetAppId)
                    || steamData.gameName
                    || `AppID: ${targetAppId}`;

                  try {
                    const storeName = await invoke<string>("get_app_name", { appId: targetAppId, lang: steamLang });
                    if (storeName) resolvedName = storeName;
                  } catch { }

                  const alias = resolveKnownCodename(resolvedName) || resolveKnownCodename(targetAppId);
                  if (alias && !gameHistoryRef.current[targetAppId]?.customName) {
                    resolvedName = alias;
                  }

                  setGameName(resolvedName); gameNameRef.current = resolvedName; currentTickGameName = resolvedName;
              }

              prevUnlockedRef.current[targetAppId] = new Set();
              if (!actualRunningAppIds.includes(targetAppId)) setSessionUnlocks([]);

              try {
                const dbUrl = `${GITHUB_DB_BASE_URL}/${targetAppId}.json?t=${Date.now()}`;
                const dbRes = await fetch(dbUrl);

                if (dbRes && dbRes.ok) {
                  const communityData = await dbRes.json();
                  let cDb = [], cLinks = [], cChapters = [], cChecklists = [];
                  let cGameName: string | undefined = undefined;

                  if (Array.isArray(communityData)) {
                    cDb = communityData;
                  } else {
                    cDb = Array.isArray(communityData.achievements) ? communityData.achievements : [];

                    cLinks = Array.isArray(communityData.links) ? communityData.links.map((l: any) =>
                      typeof l === "string" ? { title: "Community Link", url: l } : l
                    ) : [];

                    cChapters = Array.isArray(communityData.chapters) ? communityData.chapters : [];
                    cChecklists = Array.isArray(communityData.checklists) ? communityData.checklists : [];
                    if (communityData.gameName && typeof communityData.gameName === "string") {
                      cGameName = communityData.gameName.trim();
                    }
                  }
                  communityDbCacheRef.current[targetAppId] = { db: cDb, links: cLinks, chapters: cChapters, checklists: cChecklists, gameName: cGameName, completion: parseCompletionRating(communityData) };
                  setHasCommunityDb(cDb.length > 0);

                  if (cGameName && !gameHistoryRef.current[targetAppId]?.customName) {
                    setGameName(cGameName);
                    gameNameRef.current = cGameName;
                    currentTickGameName = cGameName;
                  }

                  if (cChecklists.length > 0) {
                    mergeCommunityChecklists(targetAppId, cChecklists);
                  }
                } else {
                  communityDbCacheRef.current[targetAppId] = { db: [], links: [], chapters: [] };
                  setHasCommunityDb(false);
                }
              } catch (e) {
                communityDbCacheRef.current[targetAppId] = { db: [], links: [], chapters: [] };
                setHasCommunityDb(false);
              }

              const isTargetCommunityDisabled = !!settingsRef.current.disabledCommunityDbGames?.[targetAppId];
              setCommunityLinks(isTargetCommunityDisabled ? [] : (communityDbCacheRef.current[targetAppId]?.links || []));
              setSelectedChapter("ALL"); setSelectedSteamGroup("ALL"); setSearchQuery(""); setSortOrder("DEFAULT"); setGuidedMode(false); setMissableAlertDismissed(false);
              setIsProfilePrivate(false);

          } catch(e) {}
        } else {
          setGameHistory(prev => {
              if (prev[targetAppId]) {
                  currentTickGameName = prev[targetAppId].customName || prev[targetAppId].name;
                  if (gameNameRef.current === "Loading..." || gameNameRef.current === "Library Dashboard") {
                      setGameName(currentTickGameName); gameNameRef.current = currentTickGameName;
                  }
              }
              return prev;
          });

          const cData = communityDbCacheRef.current[targetAppId];
          const isTargetCommunityDisabled = !!settingsRef.current.disabledCommunityDbGames?.[targetAppId];
          if (cData) {
            setCommunityLinks(isTargetCommunityDisabled ? [] : cData.links);
            setHasCommunityDb(cData.db.length > 0);
          }
        }

        if (!schemaJustLoaded && !options.forceTabSwitch) {
          if (isTargetXbox || isTargetPSN) {
            if (now - lastXboxNetworkFetchRef.current < 60000) return;
          } else if (isTargetRA) {
            if (now - lastNetworkFetchRef.current < 15000) return;
          } else {
            const isLiveSteam = actualRunningAppIds.includes(targetAppId);
            const fetchDelay = isLiveSteam ? 3000 : 15000;
            if (now - lastNetworkFetchRef.current < fetchDelay) return;
          }
        }

        if (isTargetXbox) lastXboxNetworkFetchRef.current = now; else lastNetworkFetchRef.current = now;

        try {
            const gameEdits = allLocalEditsRef.current[targetAppId] || {};
            let merged: MergedAchievement[] = [];

            const isTargetCommunityDisabled = !!settingsRef.current.disabledCommunityDbGames?.[targetAppId];
            const cData = isTargetCommunityDisabled
              ? { db: [], links: [], chapters: [] }
              : (communityDbCacheRef.current[targetAppId] || { db: [], links: [], chapters: [] });

            if (isTargetRA) {
                const pureId = targetAppId.replace("RA_", "");
                const raGameStr = await invoke<string>("get_ra_achievements", { user: ra.user, apiKey: ra.key, gameId: pureId });
                const raData = safeParseJSON(raGameStr, {});
                const raAch = Object.values(raData.Achievements || {}) as any[];

                const totalPlayers = Math.max(Number(raData.NumDistinctPlayersCasual || raData.NumDistinctPlayers || raData.NumPlayers || 1), 1);

                merged = raAch.map(a => {
                    const apiname = a.ID.toString();
                    const communityAch = cData.db.find((m: any) => m.apiname === apiname) || {};
                    const localEdit = gameEdits[apiname] || {};

                    const rawType = a.type || a.Type || "";
                    const isOfficialMissable = typeof rawType === "string" && rawType.toLowerCase() === "missable";
                    const calcPercent = (Number(a.NumAwarded || 0) / totalPlayers) * 100;

                    return {
                        apiname, display_name: communityAch.display_name || a.Title, description: communityAch.description || a.Description,
                        icon: `https://media.retroachievements.org/Badge/${a.BadgeName}.png`, icongray: `https://media.retroachievements.org/Badge/${a.BadgeName}_lock.png`,
                        unlocked: !!a.DateEarned, is_official_missable: isOfficialMissable,
                        is_missable: isOfficialMissable ? true : (localEdit.is_missable ?? communityAch.is_missable ?? false),
                        is_spoiler: localEdit.is_spoiler ?? communityAch.is_spoiler ?? false, chapter: localEdit.chapter ?? communityAch.chapter ?? "",
                        hint: localEdit.hint ?? communityAch.hint ?? "", video_url: localEdit.video_url ?? communityAch.video_url ?? "",
                        notes: localEdit.notes || "", globalPercent: Math.min(calcPercent, 100),
                        ra_points: a.Points != null ? Number(a.Points) : undefined, ra_trueratio: a.TrueRatio != null ? Number(a.TrueRatio) : undefined,
                        ra_type: typeof rawType === "string" && rawType ? rawType.toLowerCase() : undefined,
                        requires: localEdit.requires ?? communityAch.requires ?? [], voids: localEdit.voids ?? communityAch.voids ?? [],
                    };
                });
            } else if (isTargetXbox) {
                const pureId = targetAppId.replace("XBOX_", "");
                const xboxGameStr = await invoke<string>("get_xbox_achievements", { apiKey: xbox.apiKey, xuid: xbox.xuid, titleId: pureId });
                const xboxData = unwrapXboxData(safeParseJSON(xboxGameStr, {}));
                const xboxAch = Array.isArray(xboxData.achievements) ? xboxData.achievements : [];

                merged = xboxAch.map((a: any) => {
                    const apiname = (a.id ?? a.achievementId ?? "").toString();
                    const communityAch = cData.db.find((m: any) => m.apiname === apiname) || {};
                    const localEdit = gameEdits[apiname] || {};

                    const isUnlocked = a.progressState === "Achieved" || a.unlocked === true;
                    const icon = Array.isArray(a.mediaAssets) ? a.mediaAssets.find((m: any) => m.type === "Icon")?.url : undefined;
                    const rarityPct = a.rarity?.currentPercentage ?? a.progression?.requirements?.[0]?.rarity?.currentPercentage;
                    const baseDesc = isUnlocked ? a.description : (a.lockedDescription || a.description);

                    return {
                        apiname, display_name: communityAch.display_name || a.name, description: communityAch.description || baseDesc,
                        icon: icon || "", icongray: icon || "", unlocked: isUnlocked,
                        is_missable: localEdit.is_missable ?? communityAch.is_missable ?? false, is_spoiler: localEdit.is_spoiler ?? communityAch.is_spoiler ?? false,
                        chapter: localEdit.chapter ?? communityAch.chapter ?? "", hint: localEdit.hint ?? communityAch.hint ?? "",
                        video_url: localEdit.video_url ?? communityAch.video_url ?? "", notes: localEdit.notes || "",
                        globalPercent: typeof rarityPct === "number" ? rarityPct : undefined,
                        xbox_gamerscore: a.rewards?.find((r: any) => r.type === "Gamerscore")?.value != null ? Number(a.rewards.find((r: any) => r.type === "Gamerscore").value) : undefined,
                        requires: localEdit.requires ?? communityAch.requires ?? [], voids: localEdit.voids ?? communityAch.voids ?? [],
                    };
                }).filter((a: MergedAchievement) => a.apiname);

            } else if (isTargetPSN) {
                const pureId = targetAppId.replace("PSN_", "");
                const psnDataStr = await invoke<string>("get_psn_trophies", { accessToken: psn.accessToken, accountId: psn.accountId, npCommunicationId: pureId });
                const psnData = safeParseJSON(psnDataStr, { schema: { trophies: [] }, progress: { trophies: [] } });

                if (psnData.error === "INVALID_TOKEN") {
                  psnAuthErrorRef.current = true;
                  setPsnAuthError(true);
                  showPsnExpiredToast();
                  return;
                }

                const schemaAchs = Array.isArray(psnData.schema.trophies) ? psnData.schema.trophies : [];
                const progAchs = Array.isArray(psnData.progress.trophies) ? psnData.progress.trophies : [];

                merged = schemaAchs.map((a: any) => {
                    const apiname = (a.trophyId ?? "").toString();
                    const communityAch = cData.db.find((m: any) => m.apiname === apiname) || {};
                    const localEdit = gameEdits[apiname] || {};
                    const prog = progAchs.find((p: any) => p.trophyId === a.trophyId) || {};

                    const isUnlocked = prog.earned === true;
                    const rarityPct = prog.trophyEarnedRate ? Number(prog.trophyEarnedRate) : undefined;

                    return {
                        apiname, display_name: communityAch.display_name || a.trophyName, description: communityAch.description || a.trophyDetail,
                        icon: a.trophyIconUrl || "", icongray: a.trophyIconUrl || "", unlocked: isUnlocked,
                        is_missable: localEdit.is_missable ?? communityAch.is_missable ?? false, is_spoiler: localEdit.is_spoiler ?? communityAch.is_spoiler ?? (a.trophyHidden || false),
                        chapter: localEdit.chapter ?? communityAch.chapter ?? "", hint: localEdit.hint ?? communityAch.hint ?? "",
                        video_url: localEdit.video_url ?? communityAch.video_url ?? "", notes: localEdit.notes || "",
                        globalPercent: rarityPct,
                        requires: localEdit.requires ?? communityAch.requires ?? [], voids: localEdit.voids ?? communityAch.voids ?? [],
                    };
                }).filter((a: MergedAchievement) => a.apiname);

            } else {
                const achRes = await invoke<string>("get_achievements", { steamId, appId: targetAppId, apiKey: key, lang: steamLang });
                const liveData = safeParseJSON(achRes);

                const currentSchema = schemaCacheRef.current[targetAppId] || [];
                const currentPcts = percentagesCacheRef.current[targetAppId] || new Map();

                const hasNoAchievements = currentSchema.filter(a => !a.appIdMarker).length === 0;
                setIsProfilePrivate(!hasNoAchievements && liveData.error === "PRIVATE_PROFILE");
                const playerAchievements = liveData.playerstats?.achievements || [];

                merged = currentSchema.map((schemaAch) => {
                  if (schemaAch.appIdMarker) return schemaAch;
                  const liveAch = playerAchievements.find((a: any) => a.apiname === schemaAch.name);
                  const communityAch = cData.db.find((m: any) => m.apiname === schemaAch.name) || {};
                  const localEdit = gameEdits[schemaAch.name] || {};

                  return {
                    apiname: schemaAch.name, display_name: communityAch.display_name || schemaAch.displayName, description: communityAch.description || schemaAch.description,
                    icon: schemaAch.icon, icongray: schemaAch.icongray, unlocked: liveAch ? liveAch.achieved === 1 : false,
                    is_missable: localEdit.is_missable ?? communityAch.is_missable ?? false, is_spoiler: localEdit.is_spoiler ?? communityAch.is_spoiler ?? false,
                    chapter: localEdit.chapter ?? communityAch.chapter ?? "", hint: localEdit.hint ?? communityAch.hint ?? "",
                    video_url: localEdit.video_url ?? communityAch.video_url ?? "", notes: localEdit.notes || "",
                    globalPercent: currentPcts.get(schemaAch.name), requires: localEdit.requires ?? communityAch.requires ?? [], voids: localEdit.voids ?? communityAch.voids ?? [],
                    steam_group: schemaAch.groupid, archived: schemaAch.archived,
                  };
                }).filter(a => a.apiname);
                merged = hideUnearnableSteamAchievements(merged, steamGroupsCacheRef.current[targetAppId]);
            }

            if (selectedAppIdRef.current !== targetAppId) {
                achievementsCacheRef.current[targetAppId] = merged;
                updateHistorySafely(targetAppId, currentTickGameName, merged, isTargetRA);
                return;
            }

            const currentlyUnlocked = new Set(merged.filter(a => a.unlocked).map(a => a.apiname));
            const prevUnlocked = prevUnlockedRef.current[targetAppId];

            if (prevUnlocked && prevUnlocked.size > 0 && actualRunningAppIds.includes(targetAppId)) {
              const newSessionUnlocks: typeof sessionUnlocks = [];
              for (const apiname of currentlyUnlocked) {
                if (!prevUnlocked.has(apiname)) {
                  const achFull = merged.find(m => m.apiname === apiname);
                  if (achFull) {
                    newSessionUnlocks.push({ time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), ach: achFull });
                    toast.success(`Unlocked: ${achFull.display_name}`, { icon: isTargetRA ? '🎮' : isTargetXbox ? '🟩' : '🏆', style: { background: 'var(--card-bg)', color: 'var(--text-main)', border: '1px solid var(--accent-green)' } });

                    if (!isTargetRA && !isTargetXbox && settingsRef.current.autoScreenshots !== false) {
                        invoke("take_unlock_screenshot", { gameName: currentTickGameName, achTitle: achFull.display_name, achIconUrl: achFull.icon }).catch(console.error);
                    }
                  }
                }
              }
              if (newSessionUnlocks.length > 0) { playUnlockSound(); setSessionUnlocks(prev => [...newSessionUnlocks, ...prev]); }
            }
            prevUnlockedRef.current[targetAppId] = currentlyUnlocked;

            setAchievements(prev => {
              if (prev.length === 0 || prev.length !== merged.length) {
                updateHistorySafely(targetAppId, currentTickGameName, merged, isTargetRA);
                achievementsCacheRef.current[targetAppId] = merged; return merged;
              }
              let changed = false;
              const next = prev.map((old, i) => {
                const m = merged[i];
                if (
                  old.unlocked !== m.unlocked || old.chapter !== m.chapter || old.hint !== m.hint || old.video_url !== m.video_url ||
                  old.is_missable !== m.is_missable || old.is_spoiler !== m.is_spoiler || old.notes !== m.notes || old.globalPercent !== m.globalPercent ||
                  old.ra_points !== m.ra_points || old.ra_trueratio !== m.ra_trueratio || old.is_official_missable !== m.is_official_missable ||
                  old.display_name !== m.display_name || old.description !== m.description ||
(old.requires || []).join("|") !== (m.requires || []).join("|") || (old.voids || []).join("|") !== (m.voids || []).join("|")
                ) { changed = true; return m; }
                return old;
              });
              if (changed) {
                  updateHistorySafely(targetAppId, currentTickGameName, next, isTargetRA);
                  achievementsCacheRef.current[targetAppId] = next;
              }
              return changed ? next : prev;
            });

        } catch (error) {}
      } finally {
        tickInFlightRef.current = false;
        if (pendingTickRef.current) { pendingTickRef.current = false; setTimeout(() => tickRef.current({ forceTabSwitch: true }), 0); }
      }
    };
    tickRef.current = tick;
    tick();
    const interval = window.setInterval(tick, 3000);
    return () => clearInterval(interval);
  }, [appState]);

  const fetchAchievementsForAppId = async (appId: string): Promise<MergedAchievement[]> => {
    const ra = raCredsRef.current;
    const xbox = xboxCredsRef.current;
    const psn = psnCredsRef.current;
    const key = apiKeyRef.current;
    const steamId = cachedSteamIdRef.current;
    const isRA = appId.startsWith("RA_");
    const isXbox = appId.startsWith("XBOX_");
    const isPSN = appId.startsWith("PSN_");
    const currentLang = settingsRef.current.language || "en";
    const steamLang = STEAM_LANG_MAP[currentLang] || "english";
    const gameEdits = allLocalEditsRef.current[appId] || {};

    if (!communityDbCacheRef.current[appId]) {
      try {
        const dbUrl = `${GITHUB_DB_BASE_URL}/${appId}.json?t=${Date.now()}`;
        const dbRes = await fetch(dbUrl);
        if (dbRes && dbRes.ok) {
          const communityData = await dbRes.json();
          let cDb = [], cLinks = [], cChapters = [];
          let cGameName: string | undefined = undefined;
          if (Array.isArray(communityData)) { cDb = communityData; }
          else {
            cDb = Array.isArray(communityData.achievements) ? communityData.achievements : [];
            cLinks = Array.isArray(communityData.links) ? communityData.links.map((l: any) =>
              typeof l === "string" ? { title: "Community Link", url: l } : l
            ) : [];
            cChapters = Array.isArray(communityData.chapters) ? communityData.chapters : [];
            if (communityData.gameName && typeof communityData.gameName === "string") {
              cGameName = communityData.gameName.trim();
            }
          }
          communityDbCacheRef.current[appId] = { db: cDb, links: cLinks, chapters: cChapters, gameName: cGameName, completion: parseCompletionRating(communityData) };
        } else {
          communityDbCacheRef.current[appId] = { db: [], links: [], chapters: [] };
        }
      } catch { communityDbCacheRef.current[appId] = { db: [], links: [], chapters: [] }; }
    }

    const isCommunityDisabled = !!settingsRef.current.disabledCommunityDbGames?.[appId];
    const cData = isCommunityDisabled
      ? { db: [], links: [], chapters: [] }
      : (communityDbCacheRef.current[appId] || { db: [], links: [], chapters: [] });

    let merged: MergedAchievement[] = [];

    if (isRA) {
      const pureId = appId.replace("RA_", "");
      const raGameStr = await invoke<string>("get_ra_achievements", { user: ra.user, apiKey: ra.key, gameId: pureId });
      const raData = safeParseJSON(raGameStr, {});
      const raAch = Object.values(raData.Achievements || {}) as any[];
      const totalPlayers = Math.max(Number(raData.NumDistinctPlayersCasual || raData.NumDistinctPlayers || raData.NumPlayers || 1), 1);

      merged = raAch.map(a => {
        const apiname = a.ID.toString();
        const communityAch = cData.db.find((m: any) => m.apiname === apiname) || {};
        const localEdit = gameEdits[apiname] || {};
        const rawType = a.type || a.Type || "";
        const isOfficialMissable = typeof rawType === "string" && rawType.toLowerCase() === "missable";
        const calcPercent = (Number(a.NumAwarded || 0) / totalPlayers) * 100;
        return {
          apiname, display_name: communityAch.display_name || a.Title, description: communityAch.description || a.Description,
          icon: `https://media.retroachievements.org/Badge/${a.BadgeName}.png`, icongray: `https://media.retroachievements.org/Badge/${a.BadgeName}_lock.png`,
          unlocked: !!a.DateEarned, is_official_missable: isOfficialMissable,
          is_missable: isOfficialMissable ? true : (localEdit.is_missable ?? communityAch.is_missable ?? false),
          is_spoiler: localEdit.is_spoiler ?? communityAch.is_spoiler ?? false, chapter: localEdit.chapter ?? communityAch.chapter ?? "",
          hint: localEdit.hint ?? communityAch.hint ?? "", video_url: localEdit.video_url ?? communityAch.video_url ?? "",
          notes: localEdit.notes || "", globalPercent: Math.min(calcPercent, 100),
          ra_points: a.Points != null ? Number(a.Points) : undefined, ra_trueratio: a.TrueRatio != null ? Number(a.TrueRatio) : undefined,
          ra_type: typeof rawType === "string" && rawType ? rawType.toLowerCase() : undefined,
          requires: localEdit.requires ?? communityAch.requires ?? [], voids: localEdit.voids ?? communityAch.voids ?? [],
        };
      });
    } else if (isXbox) {
      const pureId = appId.replace("XBOX_", "");
      const xboxGameStr = await invoke<string>("get_xbox_achievements", { apiKey: xbox.apiKey, xuid: xbox.xuid, titleId: pureId });
      const xboxData = unwrapXboxData(safeParseJSON(xboxGameStr, {}));
      const xboxAch = Array.isArray(xboxData.achievements) ? xboxData.achievements : [];

      merged = xboxAch.map((a: any) => {
        const apiname = (a.id ?? a.achievementId ?? "").toString();
        const communityAch = cData.db.find((m: any) => m.apiname === apiname) || {};
        const localEdit = gameEdits[apiname] || {};
        const isUnlocked = a.progressState === "Achieved" || a.unlocked === true;
        const icon = Array.isArray(a.mediaAssets) ? a.mediaAssets.find((m: any) => m.type === "Icon")?.url : undefined;
        const rarityPct = a.rarity?.currentPercentage ?? a.progression?.requirements?.[0]?.rarity?.currentPercentage;
        const baseDesc = isUnlocked ? a.description : (a.lockedDescription || a.description);
        return {
          apiname, display_name: communityAch.display_name || a.name, description: communityAch.description || baseDesc,
          icon: icon || "", icongray: icon || "", unlocked: isUnlocked,
          is_missable: localEdit.is_missable ?? communityAch.is_missable ?? false, is_spoiler: localEdit.is_spoiler ?? communityAch.is_spoiler ?? false,
          chapter: localEdit.chapter ?? communityAch.chapter ?? "", hint: localEdit.hint ?? communityAch.hint ?? "",
          video_url: localEdit.video_url ?? communityAch.video_url ?? "", notes: localEdit.notes || "",
          globalPercent: typeof rarityPct === "number" ? rarityPct : undefined,
          xbox_gamerscore: a.rewards?.find((r: any) => r.type === "Gamerscore")?.value != null ? Number(a.rewards.find((r: any) => r.type === "Gamerscore").value) : undefined,
          requires: localEdit.requires ?? communityAch.requires ?? [], voids: localEdit.voids ?? communityAch.voids ?? [],
        };
      }).filter((a: MergedAchievement) => a.apiname);
    } else if (isPSN) {
      const pureId = appId.replace("PSN_", "");
      const psnDataStr = await invoke<string>("get_psn_trophies", { accessToken: psn.accessToken, accountId: psn.accountId, npCommunicationId: pureId });
      const psnData = safeParseJSON(psnDataStr, { schema: { trophies: [] }, progress: { trophies: [] } });
      if (psnData.error === "INVALID_TOKEN") return [];

      const schemaAchs = Array.isArray(psnData.schema.trophies) ? psnData.schema.trophies : [];
      const progAchs = Array.isArray(psnData.progress.trophies) ? psnData.progress.trophies : [];

      merged = schemaAchs.map((a: any) => {
        const apiname = (a.trophyId ?? "").toString();
        const communityAch = cData.db.find((m: any) => m.apiname === apiname) || {};
        const localEdit = gameEdits[apiname] || {};
        const prog = progAchs.find((p: any) => p.trophyId === a.trophyId) || {};
        const isUnlocked = prog.earned === true;
        const rarityPct = prog.trophyEarnedRate ? Number(prog.trophyEarnedRate) : undefined;
        return {
          apiname, display_name: communityAch.display_name || a.trophyName, description: communityAch.description || a.trophyDetail,
          icon: a.trophyIconUrl || "", icongray: a.trophyIconUrl || "", unlocked: isUnlocked,
          is_missable: localEdit.is_missable ?? communityAch.is_missable ?? false, is_spoiler: localEdit.is_spoiler ?? communityAch.is_spoiler ?? (a.trophyHidden || false),
          chapter: localEdit.chapter ?? communityAch.chapter ?? "", hint: localEdit.hint ?? communityAch.hint ?? "",
          video_url: localEdit.video_url ?? communityAch.video_url ?? "", notes: localEdit.notes || "",
          globalPercent: rarityPct, requires: localEdit.requires ?? communityAch.requires ?? [], voids: localEdit.voids ?? communityAch.voids ?? [],
        };
      }).filter((a: MergedAchievement) => a.apiname);
    } else {
      if (!schemaCacheRef.current[appId]) {
        try {
          const steamData = await loadSteamSchema(appId, key, steamLang, steamId);
          schemaCacheRef.current[appId] = steamData.schema;
          percentagesCacheRef.current[appId] = steamData.percentages;
          steamGroupsCacheRef.current[appId] = steamData.groups;
        } catch { schemaCacheRef.current[appId] = [{ appIdMarker: appId }]; }
      }

      const achRes = await invoke<string>("get_achievements", { steamId, appId, apiKey: key, lang: steamLang });
      const liveData = safeParseJSON(achRes);
      const currentSchema = schemaCacheRef.current[appId] || [];
      const currentPcts = percentagesCacheRef.current[appId] || new Map();
      const playerAchievements = liveData.playerstats?.achievements || [];

      merged = currentSchema.map((schemaAch) => {
        if (schemaAch.appIdMarker) return schemaAch;
        const liveAch = playerAchievements.find((a: any) => a.apiname === schemaAch.name);
        const communityAch = cData.db.find((m: any) => m.apiname === schemaAch.name) || {};
        const localEdit = gameEdits[schemaAch.name] || {};
        return {
          apiname: schemaAch.name, display_name: communityAch.display_name || schemaAch.displayName, description: communityAch.description || schemaAch.description,
          icon: schemaAch.icon, icongray: schemaAch.icongray, unlocked: liveAch ? liveAch.achieved === 1 : false,
          is_missable: localEdit.is_missable ?? communityAch.is_missable ?? false, is_spoiler: localEdit.is_spoiler ?? communityAch.is_spoiler ?? false,
          chapter: localEdit.chapter ?? communityAch.chapter ?? "", hint: localEdit.hint ?? communityAch.hint ?? "",
          video_url: localEdit.video_url ?? communityAch.video_url ?? "", notes: localEdit.notes || "",
          globalPercent: currentPcts.get(schemaAch.name), requires: localEdit.requires ?? communityAch.requires ?? [], voids: localEdit.voids ?? communityAch.voids ?? [],
          steam_group: schemaAch.groupid, archived: schemaAch.archived,
        };
      }).filter(a => a.apiname);
      merged = hideUnearnableSteamAchievements(merged, steamGroupsCacheRef.current[appId]);
    }

    return merged.filter(a => a.apiname);
  };

  useEffect(() => {
    if (!selectedAppId) return;
    const group = getGroupAppIds(selectedAppId);
    if (group.length <= 1) return;
    const siblings = group.filter(id => id !== selectedAppId);
    let cancelled = false;

    (async () => {
      for (const sib of siblings) {
        try {
          const merged = await fetchAchievementsForAppId(sib);
          if (cancelled) return;
          achievementsCacheRef.current[sib] = merged;
          updateHistorySafely(sib, gameHistoryRef.current[sib]?.customName || gameHistoryRef.current[sib]?.name || sib, merged, sib.startsWith("RA_"));
          setGroupFetchTick(t => t + 1);
        } catch {}
      }
    })();

    return () => { cancelled = true; };
  }, [selectedAppId, gameLinks]);

  const resolvePlatform = (appId: string): GameHistory["platform"] => {
    if (appId.startsWith("RA_")) return "RA";
    if (appId.startsWith("XBOX_")) return "XBOX";
    if (appId.startsWith("PSN_")) return "PSN";
    return "STEAM";
  };

  const handleToggleStartup = async () => {
    const newVal = !settingsRef.current.runOnStartup;
    try {
      if (newVal) await invoke("plugin:autostart|enable"); else await invoke("plugin:autostart|disable");
      saveSettings({ ...settingsRef.current, runOnStartup: newVal });
    } catch(e) {}
  };

  const updateHistorySafely = (appId: string, name: string, achs: MergedAchievement[], _isRA: boolean) => {
    setGameHistory(prev => {
      const existing = prev[appId];
      let safeName = existing?.customName || name;
      if (!safeName || safeName === "Library Dashboard" || safeName === "Loading...") safeName = existing?.name || appId;

      if (selectedAppIdRef.current === appId && (gameNameRef.current === "Loading..." || gameNameRef.current === "Library Dashboard" || (existing?.customName && gameNameRef.current !== existing.customName))) {
          setGameName(safeName); gameNameRef.current = safeName;
      }

      const unlockedWithPercent = achs.filter(a => a.unlocked && typeof a.globalPercent === "number" && a.globalPercent >= 0);
      let rarestUnlocked: GameHistory["rarestUnlocked"] = existing?.rarestUnlocked ?? null;
      if (unlockedWithPercent.length > 0) {
        const rarest = unlockedWithPercent.reduce((min, a) => (a.globalPercent! < min.globalPercent! ? a : min));
        const p = rarest.globalPercent!;
        const color = p >= 40 ? "#a1a1aa" : p >= 20 ? "#60a5fa" : p >= 10 ? "#c084fc" : p >= 5 ? "#f59e0b" : "#ef4444";
        rarestUnlocked = { name: rarest.display_name, percent: p, color };
      }

      const lockedWithPercent = achs.filter(a => !a.unlocked && typeof a.globalPercent === "number" && a.globalPercent >= 0);
      let easiestNext: GameHistory["easiestNext"] = null;
      if (lockedWithPercent.length > 0) {
        const easiest = lockedWithPercent.reduce((max, a) => (a.globalPercent! > max.globalPercent! ? a : max));
        const p = easiest.globalPercent!;
        const color = p >= 40 ? "#a1a1aa" : p >= 20 ? "#60a5fa" : p >= 10 ? "#c084fc" : p >= 5 ? "#f59e0b" : "#ef4444";
        easiestNext = { apiname: easiest.apiname, name: easiest.display_name, percent: p, icon: easiest.icon, color };
      }

      const steamGroups = steamGroupsCacheRef.current[appId] || [];
      const steamSets: GameHistory["steamSets"] = steamGroups.length > 1
        ? steamGroups.map(g => {
            const list = achs.filter(a => (a.steam_group ?? 0) === g.id);
            return { id: g.id, name: steamGroupLabel(g, t), color: g.color, total: list.length, unlocked: list.filter(a => a.unlocked).length };
          }).filter(g => g.total > 0)
        : undefined;

      const updated = {
        ...prev,
        [appId]: {
          appId,
          name: safeName,
          customName: existing?.customName,
          totalAch: achs.length,
          unlockedAch: achs.filter(a => a.unlocked).length,
          lastPlayed: existing?.lastPlayed ?? Date.now(),
          platform: resolvePlatform(appId),
          pinned: existing?.pinned,
          completionStatus: existing?.completionStatus,
          rarestUnlocked,
          easiestNext,
          raImageIcon: existing?.raImageIcon,
          steamSets: steamSets && steamSets.length > 1 ? steamSets : undefined
        }
      };
      invoke("save_history", { data: JSON.stringify(updated) }).catch(console.error);
      return updated;
    });
  };

  const handleRemoveGame = (game: GameHistory) => { setPendingRemoveGame(game); };
  const confirmRemoveGame = () => { if (!pendingRemoveGame) return; const appId = pendingRemoveGame.appId; setGameHistory(prev => { const updated = { ...prev }; delete updated[appId]; invoke("save_history", { data: JSON.stringify(updated) }).catch(console.error); return updated; }); if (selectedAppId === appId) { handleSelectTab(""); } setPendingRemoveGame(null); };

  const handleSelectTab = (id: string) => {
    setIsEditingGameName(false);
    setSelectedAppId(id); selectedAppIdRef.current = id;
    if (id === "") {
      setAppState("WAITING"); setAchievements([]); setHasCommunityDb(null); setGameName("Library Dashboard"); gameNameRef.current = "Library Dashboard";
      saveSettings({ ...settingsRef.current, lastSelectedTab: id }); return;
    }

    setAppState("PLAYING");

    if (gameHistory[id]) {
      const n = gameHistory[id].customName || gameHistory[id].name;
      setGameName(n);
      gameNameRef.current = n;
    } else {
      setGameName("Loading...");
      gameNameRef.current = "Loading...";
    }

    if (achievementsCacheRef.current[id]) {
      setAchievements(achievementsCacheRef.current[id]);
      const cData = communityDbCacheRef.current[id];
      const isTargetCommunityDisabled = !!settingsRef.current.disabledCommunityDbGames?.[id];
      if (cData) {
        setCommunityLinks(isTargetCommunityDisabled ? [] : cData.links);
        setHasCommunityDb(cData.db.length > 0);
      } else {
        setHasCommunityDb(null);
      }
    } else { setAchievements([]); setHasCommunityDb(null); }

    const savedSort = settingsRef.current.gameSortOrders?.[id];
    setSortOrder(savedSort ?? "DEFAULT");
    setSelectedSetFilter("ALL");
    saveSettings({ ...settingsRef.current, lastSelectedTab: id });

    lastNetworkFetchRef.current = 0; lastXboxNetworkFetchRef.current = 0;
    tickRef.current({ forceTabSwitch: true });
  };

  const handleSelectAchievement = (appId: string, apiname: string) => {
    setFilter("ALL");
    setSearchQuery("");
    setSelectedChapter("ALL");
    setSelectedSteamGroup("ALL");
    setSelectedSetFilter("ALL");
    setInnerTab("ACHIEVEMENTS");
    setEditMode(false);
    setPendingAchievementAnchor(apiname);
    handleSelectTab(appId);
  };

  const handleToggleTrack = async (apiname: string, sourceAppId?: string) => {
    const appId = sourceAppId || selectedAppIdRef.current; if (!appId) return;
    setTrackedData(prev => {
      const safePrev = (prev && typeof prev === "object" && !Array.isArray(prev)) ? prev : {};
      const gameTracked: string[] = Array.isArray(safePrev[appId]) ? safePrev[appId] : [];
      const isCurrentlyTracked = gameTracked.includes(apiname);
      const updatedGameTracked = isCurrentlyTracked ? gameTracked.filter(id => id !== apiname) : [...gameTracked, apiname];
      const newState = { ...safePrev, [appId]: updatedGameTracked };
      invoke("save_game_tracked", { appId, data: JSON.stringify(updatedGameTracked) }).catch(console.error);
      return newState;
    });
  };

  const handleEdit = (apiname: string, field: keyof LocalEdit, value: any, sourceAppId?: string) => {
    const appId = sourceAppId || selectedAppIdRef.current; if (!appId) return;
    const gameEdits = allLocalEditsRef.current[appId] || {};
    const updatedGameEdits = { ...gameEdits, [apiname]: { ...(gameEdits[apiname] || {}), [field]: value } };
    const newAllEdits = { ...allLocalEditsRef.current, [appId]: updatedGameEdits };

    setAllLocalEdits(newAllEdits);
    allLocalEditsRef.current = newAllEdits;

    if (appId === selectedAppIdRef.current) {
      setAchievements(prev => prev.map(a => a.apiname === apiname ? { ...a, [field]: value } : a));
    } else {
      achievementsCacheRef.current[appId] = (achievementsCacheRef.current[appId] || []).map(a => a.apiname === apiname ? { ...a, [field]: value } : a);
      setGroupFetchTick(t => t + 1);
    }

    invoke("save_game_edits", { appId, data: JSON.stringify(updatedGameEdits) }).catch(console.error);
  };

  const currentGameChapters = useMemo(() => {
    const groupKey = getGroupKey(selectedAppId);
    const local = allLocalChapters[groupKey];
    if (Array.isArray(local) && local.length > 0) return local;
    if (settings.disabledCommunityDbGames?.[selectedAppId]) return [];
    return communityDbCacheRef.current[selectedAppId]?.chapters ?? [];
  }, [allLocalChapters, selectedAppId, hasCommunityDb, gameLinks, settings.disabledCommunityDbGames]);

  const saveGameChapters = async (newChapters: string[]) => {
    if (!selectedAppId) return;
    const groupKey = getGroupKey(selectedAppId);
    const updated = { ...allLocalChapters, [groupKey]: newChapters };
    setAllLocalChapters(updated);
    await invoke("save_game_chapters", { appId: groupKey, data: JSON.stringify(newChapters) }).catch(console.error);
  };

  const handleAddChapter = (e: React.FormEvent) => {
    e.preventDefault(); if (!newChapterInput.trim()) return;
    const trimmed = newChapterInput.trim();
    if (!currentGameChapters.includes(trimmed)) saveGameChapters([...currentGameChapters, trimmed]);
    setNewChapterInput("");
  };

  const handleRemoveChapter = (index: number) => { const newChapters = [...currentGameChapters]; newChapters.splice(index, 1); saveGameChapters(newChapters); };
  const startRenameChapter = (index: number) => {
    setEditingChapterIndex(index);
    setEditingChapterValue(currentGameChapters[index] || "");
  };

  const cancelRenameChapter = () => {
    setEditingChapterIndex(null);
    setEditingChapterValue("");
  };

  const commitRenameChapter = () => {
    if (editingChapterIndex === null) return;
    const index = editingChapterIndex;
    const oldName = currentGameChapters[index];
    const newName = editingChapterValue.trim();
    cancelRenameChapter();
    if (!oldName || !newName || newName === oldName) return;
    if (currentGameChapters.some((c, i) => i !== index && c === newName)) {
      toast.error(t("toast.chapter_exists", "A chapter with that name already exists."));
      return;
    }

    const newChapters = [...currentGameChapters];
    newChapters[index] = newName;
    saveGameChapters(newChapters);

    let nextAllEdits = allLocalEditsRef.current;
    for (const appId of getGroupAppIds(selectedAppId)) {
      const list = appId === selectedAppId ? achievements : (achievementsCacheRef.current[appId] || []);
      const affected = list.filter(a => (a.chapter || "").trim() === oldName).map(a => a.apiname);
      if (affected.length === 0) continue;

      const gameEdits = { ...(nextAllEdits[appId] || {}) };
      for (const apiname of affected) {
        gameEdits[apiname] = { ...(gameEdits[apiname] || {}), chapter: newName };
      }
      nextAllEdits = { ...nextAllEdits, [appId]: gameEdits };
      invoke("save_game_edits", { appId, data: JSON.stringify(gameEdits) }).catch(console.error);

      const rename = (a: MergedAchievement) => affected.includes(a.apiname) ? { ...a, chapter: newName } : a;
      if (appId === selectedAppId) {
        setAchievements(prev => prev.map(rename));
      } else {
        achievementsCacheRef.current[appId] = (achievementsCacheRef.current[appId] || []).map(rename);
      }
    }
    allLocalEditsRef.current = nextAllEdits;
    setAllLocalEdits(nextAllEdits);
    setGroupFetchTick(tick => tick + 1);

    setAllChecklists(prev => {
      const gameData = prev[selectedAppId];
      if (!gameData) return prev;
      let changed = false;
      const collections = gameData.collections.map(col => ({
        ...col,
        checklists: col.checklists.map(list => ({
          ...list,
          items: list.items.map(item => {
            if ((item.chapter || "").trim() !== oldName) return item;
            changed = true;
            return { ...item, chapter: newName };
          })
        }))
      }));
      if (!changed) return prev;
      const updated = { ...prev, [selectedAppId]: { ...gameData, collections } };
      invoke("save_game_checklists", { appId: selectedAppId, data: JSON.stringify(updated[selectedAppId]) }).catch(console.error);
      return updated;
    });

    if (selectedChapter === oldName) setSelectedChapter(newName);
  };

  const handleMoveChapter = (index: number, direction: number) => {
    if (index + direction < 0 || index + direction >= currentGameChapters.length) return;
    const newChapters = [...currentGameChapters];
    const temp = newChapters[index]; newChapters[index] = newChapters[index + direction]; newChapters[index + direction] = temp;
    saveGameChapters(newChapters);
  };

  const generateUnifiedExportJSON = (targetAppId: string, opts: { includeAchievements?: boolean, includeChecklists?: boolean, includeGuide?: boolean } = {}) => {
    const dbCache = communityDbCacheRef.current[targetAppId] || { db: [], links: [], chapters: [] };
    const cData = dbCache.db || [];
    const cLinks = dbCache.links || [];
    const gameEdits = allLocalEdits[targetAppId] || {};

    let safeGameName = gameHistory[targetAppId]?.customName || gameHistory[targetAppId]?.name || targetAppId;

    const payload: Record<string, unknown> = {
      gameName: safeGameName
    };

    if (opts.includeAchievements !== false && opts.includeChecklists !== true && opts.includeGuide !== true) {
      const gameAchievements = displayedAchievements.filter(a => a._appId === targetAppId);

      const unifiedAchievements = gameAchievements.map(ach => {
        const orig = cData.find((m: any) => m.apiname === ach.apiname) || {};
        const edits = gameEdits[ach.apiname] || {};
        return {
          apiname: ach.apiname, display_name: orig.display_name || ach.display_name, description: orig.description || ach.description,
          chapter: edits.chapter ?? orig.chapter ?? "", hint: edits.hint ?? orig.hint ?? "", is_missable: edits.is_missable ?? orig.is_missable ?? false,
          is_spoiler: edits.is_spoiler ?? orig.is_spoiler ?? false, video_url: edits.video_url ?? orig.video_url ?? "", requires: edits.requires ?? orig.requires ?? [], voids: edits.voids ?? orig.voids ?? []
        };
      });

      const mergedLinksMap = new Map();
      cLinks.forEach((l: any) => mergedLinksMap.set(l.url, { title: l.title, url: l.url }));

      const specificGameLinks = userLinks.filter(l => l.appId === targetAppId);
      specificGameLinks.forEach(l => mergedLinksMap.set(l.url, { title: l.title, url: l.url }));

      const completion = settings.completionRatings?.[targetAppId] ?? communityDbCacheRef.current[targetAppId]?.completion;
      if (hasCompletionRating(completion)) payload.completion = completion;

      payload.chapters = currentGameChapters;
      payload.links = Array.from(mergedLinksMap.values());
      payload.achievements = unifiedAchievements;
    }

    if (opts.includeChecklists) {
      const gameChecklistData = allChecklists[targetAppId];
      if (gameChecklistData && gameChecklistData.collections.length > 0) {
        const activeCol = gameChecklistData.collections.find(c => c.id === gameChecklistData.activeCollectionId) || gameChecklistData.collections[0];
        payload.checklists = activeCol.checklists.map(list => ({
          id: list.id,
          title: list.title,
          items: list.items.map(({ completed, ...contentOnly }) => contentOnly),
        }));
      } else {
        payload.checklists = [];
      }
    }

    if (opts.includeGuide) {
      const guideData = allGuides[targetAppId];
      if (guideData && guideData.activePlaythroughId) {
        const pt = guideData.playthroughs.find(p => p.id === guideData.activePlaythroughId);
        if (pt) payload.guide = pt;
      }
    }

    return JSON.stringify(payload, null, 2);
  };

  const handleExportJSON = async (targetAppId: string) => {
    try {
      const safeGameName = gameHistory[targetAppId]?.customName || gameHistory[targetAppId]?.name || targetAppId;
      const opts = {
        includeAchievements: innerTab === "ACHIEVEMENTS",
        includeChecklists: innerTab === "CHECKLISTS",
        includeGuide: innerTab === "GUIDE"
      };

      const jsonString = generateUnifiedExportJSON(targetAppId, opts);
      const suffix = innerTab === "CHECKLISTS" ? "_checklists" : innerTab === "GUIDE" ? "_guide" : "_data";
      const filename = `${safeGameName.replace(/[^a-z0-9]/gi, '_').toLowerCase()}${suffix}.json`;

      await invoke<string>("save_file_dialog", { filename, content: jsonString });
      toast.success("JSON exported successfully!");
    } catch (e) {
      if (e !== "Cancelled by user") toast.error(`Failed to export JSON: ${e}`);
    }
  };

  const handleExportHTML = async (targetAppId: string) => {
    try {
      const safeGameName = gameHistory[targetAppId]?.customName || gameHistory[targetAppId]?.name || targetAppId;

      let bodyContent = "";
      let docTitle = "";
      let suffix = "";

      if (innerTab === "CHECKLISTS") {
        const gameChecklistData = allChecklists[targetAppId];
        const activeCol = gameChecklistData?.collections.find(c => c.id === gameChecklistData.activeCollectionId) || gameChecklistData?.collections[0];
        const gameChecklistsForExport = activeCol?.checklists || [];

        suffix = "_checklists";
        docTitle = `${safeGameName} - Checklists`;
        bodyContent = `
          <h1>${safeGameName} - Checklists</h1>
          ${gameChecklistsForExport.length === 0 ? '<p>No checklists found.</p>' : ''}
          ${gameChecklistsForExport.map(list => `
            <h2 style="color: #f4f4f5; border-bottom: 1px solid #3f3f46; padding-bottom: 6px; margin-top: 1.5rem;">${list.title} <span style="color: #a1a1aa; font-size: 0.8rem; font-weight: normal;">(${list.items.filter(i => i.completed).length}/${list.items.length})</span></h2>
            <div class="ach-grid">
              ${list.items.map(item => `<div class="ach ${item.completed ? 'unlocked' : ''}">${item.imageUrl ? `<img src="${item.imageUrl}" />` : ''}<div>${item.chapter ? `<div class="missable" style="color:#60a5fa;border-color:#60a5fa;">${item.chapter}</div>` : ''}<h3>${item.name} ${item.completed ? '✅' : '⬜'}</h3>${item.location ? `<p style="color:#f59e0b;">📍 ${item.location}</p>` : ''}${item.desc ? `<p>${item.desc}</p>` : ''}</div></div>`).join('')}
            </div>
          `).join('')}
        `;
      } else if (innerTab === "GUIDE") {
        const guide = allGuides[targetAppId];
        const activePt = guide?.playthroughs.find(p => p.id === guide.activePlaythroughId) || guide?.playthroughs[0];

        suffix = "_guide";
        docTitle = `${safeGameName} - Guide`;

        if (activePt) {
          bodyContent = `
            <h1>${safeGameName} - Guide (${activePt.name})</h1>
            ${activePt.indexes.map((idx, i) => `
              <h2 style="color: #f59e0b; margin-top: 1.5rem;">${i + 1}. ${idx.title}</h2>
              <div style="background: #27272a; padding: 1rem; border-radius: 8px; border: 1px solid #3f3f46; margin-bottom: 1rem;">
                ${idx.blocks.map(b => {
                  if (b.type === 'text') return `<div style="margin-bottom: 10px;">${b.content.replace(/\n/g, '<br/>')}</div>`;
                  if (b.type === 'achievement') return `<div style="color: #34d399; font-weight: bold; margin-bottom: 10px;">🏆 Achievement: ${b.content}</div>`;
                  if (b.type === 'checklist') return `<div style="color: #60a5fa; font-weight: bold; margin-bottom: 10px;">📋 Item: ${b.content}</div>`;
                  if (b.type === 'media') return `<div style="margin-bottom: 10px;"><a href="${b.content}" target="_blank" style="color: #f59e0b;">View Media</a></div>`;
                  return '';
                }).join('')}
              </div>
            `).join('')}
          `;
        } else {
          bodyContent = `<h1>${safeGameName} - Guide</h1><p>No guide available.</p>`;
        }
      } else {
        const gameAchievements = displayedAchievements.filter(a => a._appId === targetAppId);
        suffix = "_achievements";
        docTitle = `${safeGameName} - Achievements`;
        bodyContent = `
          <h1>${safeGameName} - Achievements</h1>
          <div class="ach-grid">
            ${gameAchievements.map(a => `<div class="ach ${a.unlocked ? 'unlocked' : ''}"><img src="${a.unlocked ? a.icon : a.icongray}" /><div>${a.is_missable ? '<div class="missable">MISSABLE</div>' : ''}<h3>${a.display_name} ${a.unlocked ? '✅' : '⬜'}</h3><p>${a.description}</p>${a.hint ? `<p style="margin-top: 5px; color: #f59e0b;">💡 ${a.hint}</p>` : ''}</div></div>`).join('')}
          </div>
        `;
      }

      const htmlTemplate = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${docTitle}</title><style>
        body { font-family: system-ui, sans-serif; background: #18181b; color: #f4f4f5; max-width: 1000px; margin: 0 auto; padding: 2rem; }
        h1 { color: #34d399; }
        .ach-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 1rem; }
        .ach { display: flex; gap: 1rem; background: #27272a; padding: 1rem; border-radius: 8px; border: 1px solid #3f3f46; min-width: 0; }
        .ach.unlocked { opacity: 0.6; }
        img { width: 64px; height: 64px; border-radius: 4px; object-fit: cover; flex-shrink: 0; }
        h3 { margin: 0 0 0.5rem 0; font-size: 1.1rem; }
        p { margin: 0; color: #a1a1aa; font-size: 0.9rem;}
        .missable { color: #ef4444; font-weight: bold; font-size: 0.8rem; border: 1px solid currentColor; padding: 2px 6px; border-radius: 4px; display: inline-block; margin-bottom: 5px;}
        @media (max-width: 768px) { .ach-grid { grid-template-columns: 1fr; } }
      </style></head><body>
        ${bodyContent}
      </body></html>`;

      await invoke<string>("save_file_dialog", { filename: `${safeGameName.replace(/[^a-z0-9]/gi, '_').toLowerCase()}${suffix}.html`, content: htmlTemplate });
      toast.success("HTML exported successfully!");
    } catch (e) { if (e !== "Cancelled by user") toast.error(`Failed to save: ${e}`); }
  };

  const checkDbFileExists = async (targetAppId: string, force = false): Promise<boolean | null> => {
    if (!targetAppId) return null;
    if (!force && targetAppId in dbFileExists) return dbFileExists[targetAppId];
    try {
      const res = await fetch(`${GITHUB_DB_BASE_URL}/${targetAppId}.json?t=${Date.now()}`, { cache: "no-store" });
      if (res.ok || res.status === 404) {
        const exists = res.ok;
        setDbFileExists(prev => ({ ...prev, [targetAppId]: exists }));
        return exists;
      }
    } catch {}
    return null;
  };

  const handleCreatePR = async (targetAppId: string) => {
    try {
      const jsonString = generateUnifiedExportJSON(targetAppId, { includeChecklists: false }) + "\n";

      await navigator.clipboard.writeText(jsonString);

      await new Promise(resolve => setTimeout(resolve, 200));

      const fileExists = (await checkDbFileExists(targetAppId, true)) ?? dbFileExists[targetAppId] ?? false;

      const targetUrl = fileExists
        ? `https://github.com/batureren/achievement-scavenger-database/edit/main/games/${targetAppId}.json`
        : `https://github.com/batureren/achievement-scavenger-database/new/main/games?filename=${targetAppId}.json`;

      setPrNoticeSeconds(PR_NOTICE_SECONDS);
      setPrNotice({ mode: fileExists ? "edit" : "new", url: targetUrl });
    } catch (err) {
      toast.error(`Failed to copy to clipboard: ${err}`);
    }
  };

  const openPrNoticeUrl = () => {
    if (!prNotice) return;
    const url = prNotice.url;
    setPrNotice(null);
    open(url).catch(err => toast.error(`${err}`));
  };

  useEffect(() => {
    if (!prNotice) return;
    if (prNoticeSeconds <= 0) { openPrNoticeUrl(); return; }
    const timer = window.setTimeout(() => setPrNoticeSeconds(sec => sec - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [prNotice, prNoticeSeconds]);

  useEffect(() => {
    if (!prNotice) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPrNotice(null);
      if (e.key === "Enter") openPrNoticeUrl();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [prNotice]);

  const prTargetAppId = selectedSetFilter === "ALL" ? selectedAppId : selectedSetFilter;
  const prTargetHasDb = !!prTargetAppId && dbFileExists[prTargetAppId] === true;

  useEffect(() => {
    if (prTargetAppId) checkDbFileExists(prTargetAppId);
  }, [prTargetAppId, hasCommunityDb]);

  const currentGameTracked = useMemo(() => Array.isArray(trackedData[selectedAppId]) ? trackedData[selectedAppId] : [], [trackedData, selectedAppId]);

  const displayedAchievements: MergedAchievement[] = useMemo(() => {
    const steamSetFor = (appId: string, a: MergedAchievement) => {
      const groups = steamGroupsCacheRef.current[appId];
      if (!groups || groups.length < 2 || a.steam_group === undefined) return {};
      const g = groups.find(x => x.id === a.steam_group);
      return g ? { _steamSetName: steamGroupLabel(g, t), _steamSetColor: g.color } : {};
    };
    const group = getGroupAppIds(selectedAppId);
    if (group.length <= 1) return achievements.map(a => ({ ...a, _appId: selectedAppId, ...steamSetFor(selectedAppId, a) }));
    return group.flatMap(id => {
      const list = id === selectedAppId ? achievements : (achievementsCacheRef.current[id] || []);
      const setName = gameHistory[id]?.customName || gameHistory[id]?.name;
      return list.map(a => ({ ...a, _appId: id, _setName: setName, ...steamSetFor(id, a) }));
    });
  }, [achievements, selectedAppId, gameLinks, gameHistory, groupFetchTick, t]);

  const isAchievementTracked = (ach: MergedAchievement) => {
    const appId = ach._appId || selectedAppId;
    const list = trackedData[appId];
    return Array.isArray(list) && list.includes(ach.apiname);
  };

  const isAchievementHintHidden = (ach: MergedAchievement) => {
    const appId = ach._appId || selectedAppId;
    return (settings.hiddenHints[appId] || []).includes(ach.apiname);
  };

  const achievementsInSelectedSet = useMemo(() => {
    if (selectedSetFilter === "ALL") return displayedAchievements;
    return displayedAchievements.filter(a => a._appId === selectedSetFilter);
  }, [displayedAchievements, selectedSetFilter]);

  const steamGroupsAppId = selectedSetFilter === "ALL" ? selectedAppId : selectedSetFilter;
  const currentSteamGroups = useMemo<SteamAchievementGroup[]>(
    () => steamGroupsCacheRef.current[steamGroupsAppId] || [],
    [steamGroupsAppId, achievements, groupFetchTick]
  );
  const steamGroupStats = useMemo(() => currentSteamGroups.map(group => {
    const list = achievementsInSelectedSet.filter(a => (a._appId || selectedAppId) === steamGroupsAppId && (a.steam_group ?? 0) === group.id);
    const notOwned = group.achievable === false;
    return {
      group,
      label: steamGroupLabel(group, t),
      total: notOwned ? Math.max(group.total, list.length) : list.length,
      unlocked: list.filter(a => a.unlocked).length,
      visible: list.length,
      notOwned,
    };
  }).filter(s => s.visible > 0 || s.notOwned), [currentSteamGroups, achievementsInSelectedSet, steamGroupsAppId, selectedAppId, t]);
  const steamGroupFilterOptions = useMemo(() => steamGroupStats.filter(s => s.visible > 0), [steamGroupStats]);
  const isSteamGroupFilterActive = selectedSteamGroup !== "ALL" && steamGroupFilterOptions.some(s => String(s.group.id) === selectedSteamGroup);

  const chapterCounts = useMemo(() => {
    const counts: Record<string, { total: number; unlocked: number }> = {};
    achievementsInSelectedSet.forEach(a => {
      const c = a.chapter?.trim() || "No Chapter";
      if (!counts[c]) counts[c] = { total: 0, unlocked: 0 };
      counts[c].total += 1;
      if (a.unlocked) counts[c].unlocked += 1;
    });
    return counts;
  }, [achievementsInSelectedSet]);

  const allKnownChaptersForDropdown = useMemo(() => {
    const list = [...currentGameChapters];
    Object.keys(chapterCounts).forEach(c => { if (c !== "No Chapter" && !list.includes(c)) list.push(c); });
    return list;
  }, [currentGameChapters, chapterCounts]);

  const totalAch = achievementsInSelectedSet.length; const unlockedAch = achievementsInSelectedSet.filter(a => a.unlocked).length; const lockedAch = totalAch - unlockedAch;
  const trackedAchCount = achievementsInSelectedSet.filter(a => isAchievementTracked(a)).length;
  const missableAchCount = achievementsInSelectedSet.filter(a => a.is_missable && !a.unlocked).length;
  const spoilerAchCount = achievementsInSelectedSet.filter(a => a.is_spoiler).length;

  const missableAlertAchs = useMemo(() => {
    if (!runningAppIds.includes(selectedAppId) && !getGroupAppIds(selectedAppId).some(id => runningAppIds.includes(id))) return [];
    if (selectedChapter === "ALL") return [];
    return achievementsInSelectedSet.filter(a => a.is_missable && !a.unlocked && (a.chapter?.trim() || "No Chapter") === selectedChapter);
  }, [achievementsInSelectedSet, runningAppIds, selectedAppId, selectedChapter, gameLinks]);

  const filteredAchievements = useMemo(() => {
    let result = achievementsInSelectedSet.filter(ach => {
      const isTracked = isAchievementTracked(ach);
      const achChapter = ach.chapter?.trim() || "No Chapter";

      if (selectedChapter !== "ALL" && achChapter !== selectedChapter) {
        return false;
      }

      if (isSteamGroupFilterActive && ((ach._appId || selectedAppId) !== steamGroupsAppId || String(ach.steam_group ?? 0) !== selectedSteamGroup)) {
        return false;
      }

      if (guidedMode) {
        if (!ach.is_missable && !ach.unlocked && !isTracked) {
          return false;
        }
      }

      if (filter === "UNLOCKED" && !ach.unlocked) return false;
      if (filter === "LOCKED" && ach.unlocked) return false;
      if (filter === "TRACKED" && !isTracked) return false;
      if (filter === "MISSABLE" && !ach.is_missable) return false;
      if (filter === "SPOILER" && !ach.is_spoiler) return false;

      if (searchQuery.trim() !== "") {
        const q = searchQuery.toLowerCase();
        if (!(ach.display_name?.toLowerCase().includes(q) || ach.description?.toLowerCase().includes(q))) return false;
      }

      return true;
    });

    if (sortOrder === "DEFAULT") { }
    else if (sortOrder === "A_Z") result.sort((a, b) => (a.display_name || "").localeCompare(b.display_name || ""));
    else if (sortOrder === "Z_A") result.sort((a, b) => (b.display_name || "").localeCompare(a.display_name || ""));
    else if (sortOrder === "RARITY_ASC") result.sort((a, b) => (a.globalPercent || 0) - (b.globalPercent || 0));
    else if (sortOrder === "RARITY_DESC") result.sort((a, b) => (b.globalPercent || 0) - (a.globalPercent || 0));
    else if (sortOrder === "CHAPTER") {
      result.sort((a, b) => {
        const chapA = a.chapter?.trim() || ""; const chapB = b.chapter?.trim() || "";
        if (chapA !== chapB) {
          const idxA = currentGameChapters.indexOf(chapA); const idxB = currentGameChapters.indexOf(chapB);
          const finalIdxA = idxA === -1 ? 9999 : idxA; const finalIdxB = idxB === -1 ? 9999 : idxB;
          if (finalIdxA !== finalIdxB) return finalIdxA - finalIdxB;
        }
        return (typeof b.globalPercent === "number" ? b.globalPercent : 0) - (typeof a.globalPercent === "number" ? a.globalPercent : 0);
      });
    }
    return result;
  }, [displayedAchievements, trackedData, filter, selectedChapter, selectedSetFilter, searchQuery, sortOrder, guidedMode, currentGameChapters, isSteamGroupFilterActive, selectedSteamGroup, steamGroupsAppId]);

  const currentGameLinks = userLinks.filter(l => l.appId === selectedAppId);
  const hiddenHintsForGame = settings.hiddenHints[selectedAppId] || [];

  const { averagePercent, rarityBreakdown, totalPoints, earnedPoints, totalTruePoints, earnedTruePoints, totalGamerscore, earnedGamerscore } = useMemo(() => {
    let sum = 0, valid = 0; const rCount = { C: 0, U: 0, R: 0, VR: 0, UR: 0 };
    let totalPts = 0, earnedPts = 0, totalTruePts = 0, earnedTruePts = 0; let totalGs = 0, earnedGs = 0;
    achievementsInSelectedSet.forEach(a => {
      if (a.globalPercent !== undefined && a.globalPercent >= 0) { sum += a.globalPercent; valid++; }
      const p = a.globalPercent || 0;
      if (p >= 40) rCount.C++; else if (p >= 20) rCount.U++; else if (p >= 10) rCount.R++; else if (p >= 5) rCount.VR++; else rCount.UR++;
      if (a.ra_points !== undefined) { totalPts += a.ra_points; totalTruePts += a.ra_trueratio ?? a.ra_points; if (a.unlocked) { earnedPts += a.ra_points; earnedTruePts += a.ra_trueratio ?? a.ra_points; } }
      if (a.xbox_gamerscore !== undefined) { totalGs += a.xbox_gamerscore; if (a.unlocked) earnedGs += a.xbox_gamerscore; }
    });
    return { averagePercent: valid > 0 ? (sum / valid).toFixed(1) : "0.0", rarityBreakdown: rCount, totalPoints: totalPts, earnedPoints: earnedPts, totalTruePoints: totalTruePts, earnedTruePoints: earnedTruePts, totalGamerscore: totalGs, earnedGamerscore: earnedGs };
  }, [achievements]);

  const isSelectedGameLive = runningAppIds.includes(selectedAppId);

  useEffect(() => {
    if (settings.discordRPCEnabled === false || appState !== "PLAYING" || !selectedAppId || gameName === "Loading..." || gameName === "Library Dashboard") {
      invoke("clear_discord_rpc").catch(() => {});
      return;
    }
    const hunting = currentGameTracked
      .map(id => achievements.find(a => a.apiname === id))
      .filter((a): a is MergedAchievement => !!a && !a.unlocked)
      .map(a => a.display_name)
      .slice(0, 10);
    const history = gameHistory[selectedAppId];
    const platform = resolvePlatform(selectedAppId);
    const isSteamGame = platform === "STEAM" && /^\d+$/.test(selectedAppId);
    const imageCandidates: string[] = [];
    if (history?.raImageIcon) {
      imageCandidates.push(history.raImageIcon.startsWith("http") ? history.raImageIcon : `https://media.retroachievements.org${history.raImageIcon}`);
    }
    if (isSteamGame) {
      imageCandidates.push(
        `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${selectedAppId}/header.jpg`,
        `https://cdn.akamai.steamstatic.com/steam/apps/${selectedAppId}/header.jpg`
      );
    }
    invoke("update_discord_rpc", {
      gameName,
      unlocked: unlockedAch,
      total: totalAch,
      hunting,
      steamAppId: isSteamGame ? selectedAppId : null,
      imageCandidates,
    }).catch(console.error);
  }, [appState, selectedAppId, gameName, unlockedAch, totalAch, currentGameTracked, achievements, settings.discordRPCEnabled, gameHistory[selectedAppId]?.raImageIcon]);

  useEffect(() => {
    if (!pendingAchievementAnchor || appState !== "PLAYING") return;
    if (!achievements.some(a => a.apiname === pendingAchievementAnchor)) return;

    const anchorId = pendingAchievementAnchor;
    const timer = setTimeout(() => {
      const el = document.getElementById(`ach-${anchorId}`);
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
        el.classList.remove("chain-highlight");
        void el.offsetWidth;
        el.classList.add("chain-highlight");
        setTimeout(() => el.classList.remove("chain-highlight"), 1500);
      }
      setPendingAchievementAnchor(null);
    }, 100);

    return () => clearTimeout(timer);
  }, [pendingAchievementAnchor, appState, achievements]);

  useEffect(() => {
    let unlistenFn: () => void;

    const setupCloseListener = async () => {
      unlistenFn = await getCurrentWebviewWindow().onCloseRequested((event) => {
        if (settingsRef.current.minimizeToTray) {
          event.preventDefault();
          getCurrentWebviewWindow().hide();
        }
      });
    };

    setupCloseListener();

    return () => {
      if (unlistenFn) unlistenFn();
    };
  }, []);

  useEffect(() => {
    if (appState === "PLAYING" && isCompanionOpen) {
      const broadcastState = () => {
        const gameInfo = gameHistory[selectedAppId] || null;
        const hiddenHintsForGame = settings.hiddenHints[selectedAppId] || [];

        let resolvedBanner = gameInfo?.raImageIcon || null;
        if (gameInfo) {
          if (gameInfo.platform === "STEAM") {
            resolvedBanner = resolvedBanner || `https://cdn.akamai.steamstatic.com/steam/apps/${selectedAppId}/header.jpg`;
          } else if (gameInfo.platform === "RA" && resolvedBanner && !resolvedBanner.startsWith("http")) {
            resolvedBanner = `https://media.retroachievements.org${resolvedBanner}`;
          }
        }

        const trackedDetails = currentGameTracked.map(id => {
          const ach = achievements.find(a => a.apiname === id);
          if (!ach) return null;

          const isHintHidden = hiddenHintsForGame.includes(ach.apiname);

          return {
            id: ach.apiname,
            name: ach.display_name,
            desc: ach.description,
            icon: ach.unlocked ? ach.icon : ach.icongray,
            unlocked: ach.unlocked,
            hint: (!isHintHidden && ach.hint) ? ach.hint : null,
            notes: ach.notes,
            videoUrl: ach.video_url
          };
        }).filter(Boolean);

        const recentDetails = sessionUnlocks.slice(0, 5).map(u => ({
          time: u.time,
          name: u.ach.display_name,
          icon: u.ach.icon
        }));

        const lightAchs: Record<string, any> = {};
        achievements.forEach(a => {
          lightAchs[a.apiname] = {
            name: a.display_name,
            icon: a.unlocked ? a.icon : a.icongray,
            unlocked: a.unlocked,
            desc: a.description
          };
        });

        const payloadObj = {
          gameName: gameName,
          unlocked: unlockedAch,
          total: totalAch,
          platform: gameInfo?.platform || "STEAM",
          banner: resolvedBanner,
          tracked: trackedDetails,
          recent: recentDetails,
          checklists: allChecklists[selectedAppId] || { appId: selectedAppId, activeCollectionId: null, collections: [] },
          guide: allGuides[selectedAppId] || null,
          guideAchs: lightAchs,
          allAchievements: achievements,
          trackedIds: currentGameTracked,
          hiddenHints: hiddenHintsForGame,
          chapterCounts: chapterCounts,
          knownChapters: allKnownChaptersForDropdown
        };

        if (!deepEqual(payloadObj, lastCompanionPayloadRef.current)) {
          lastCompanionPayloadRef.current = payloadObj;
          const payload = JSON.stringify(payloadObj);
          invoke("broadcast_to_phone", { data: payload }).catch(console.error);
        }
      };

      broadcastState();

      const syncInterval = setInterval(broadcastState, 2000);
      return () => clearInterval(syncInterval);
    }
  }, [appState, isCompanionOpen, isCompanionModalOpen, gameName, unlockedAch, totalAch, currentGameTracked, achievements, sessionUnlocks, gameHistory, selectedAppId, allGuides, allChecklists]);

  if (appState === "LOADING") return <div id="app-container"><div className="setup-screen"><h1 className="app-title">Achievement Scavenger</h1><p className="status-text">Loading...</p></div></div>;
  if (appState === "SETUP") return <div id="app-container"><SetupScreen onKeySaved={(key, ra, xbox, psn) => { setApiKey(key); apiKeyRef.current = key; setRaCreds(ra); raCredsRef.current = ra; setXboxCreds(xbox); xboxCredsRef.current = xbox; setPsnCreds(psn); psnCredsRef.current = psn; if (psn.accessToken && psn.accountId) { psnAuthErrorRef.current = false; setPsnAuthError(false); } setAppState("WAITING"); }} currentKey={apiKey} currentRa={raCreds} currentXbox={xboxCreds} currentPsn={psnCreds} t={t}/></div>;

  return (
    <div id="app-container" className={isMiniMode ? "mini-mode-active" : ""}>
      <Toaster position="bottom-right" toastOptions={{ style: { background: 'var(--card-bg)', color: 'var(--text-main)', border: '1px solid var(--border-color)' } }} />

      <MenuBar
        settings={settings} themes={themes} isMiniMode={isMiniMode} t={t}
        onToggleAlwaysOnTop={handleToggleAlwaysOnTop} onChangeTheme={handleChangeTheme} onChangeApiKey={() => setAppState("SETUP")}
        onToggleSound={() => saveSettings({ ...settingsRef.current, soundEnabled: !settingsRef.current.soundEnabled })}
        onToggleMiniMode={handleToggleMiniMode}
        onChangeOpacity={handleChangeOpacity} onSaveOpacity={handleSaveOpacity}
        onSetWindowMode={handleSetWindowMode} onChangeUiScale={handleChangeUiScale} onSaveUiScale={handleSaveUiScale}
        onChangeLanguage={handleChangeLanguage}
        onChangeOverlayStyle={handleChangeOverlayStyle}
        onToggleTransparency={handleToggleTransparency}
        onToggleStartup={handleToggleStartup}
        onOpenScreenshots={handleOpenScreenshots}
        onToggleDiscordRPC={() => saveSettings({ ...settingsRef.current, discordRPCEnabled: !(settingsRef.current.discordRPCEnabled !== false) })}
        onToggleMinimizeToTray={() => saveSettings({ ...settingsRef.current, minimizeToTray: !settingsRef.current.minimizeToTray })}
        onOpenCloudSync={() => setIsCloudSyncOpen(true)}
        onOpenCompanion={handleOpenCompanionModal}
        isCompanionRunning={isCompanionOpen}
        onChangeShortcut={handleChangeShortcut}
        setIsBackupModalOpen={setIsBackupModalOpen}
        onToggleAutoScreenshots={() => saveSettings({ ...settingsRef.current, autoScreenshots: settingsRef.current.autoScreenshots === false })}
        onChangeGeminiKey={(key) => saveSettings({ ...settingsRef.current, geminiApiKey: key })}
      />

      <PsnReauthModal
        isOpen={showPsnReauthModal}
        currentPsn={psnCreds}
        onClose={() => setShowPsnReauthModal(false)}
        onSaved={(psn) => {
          setPsnCreds(psn);
          psnCredsRef.current = psn;
          psnAuthErrorRef.current = false;
          setPsnAuthError(false);
          setShowPsnReauthModal(false);
          toast.success("PSN reconnected!");
        }}
        t={t}
      />

      <GameLinkModal
        isOpen={!!linkModalForAppId}
        appId={linkModalForAppId || ""}
        gameHistory={gameHistory}
        currentLink={linkModalForAppId ? linkForAppId(linkModalForAppId) : null}
        onLink={(otherAppId) => { if (linkModalForAppId) handleCreateGameLink(linkModalForAppId, otherAppId); setLinkModalForAppId(null); }}
        onUnlink={(idToUnlink) => { handleUnlinkGame(idToUnlink); setLinkModalForAppId(null); }}
        onClose={() => setLinkModalForAppId(null)}
        t={t}
      />

      {!isMiniMode && (
        <div className="game-tabs-bar-outer">
            <button className={`game-tab ${!selectedAppId ? "active" : ""}`} onClick={() => handleSelectTab("")}>
              <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" style={{marginRight:"5px",flexShrink:0}}><rect x="2" y="3" width="7" height="18"/><rect x="9" y="3" width="7" height="18"/><rect x="16" y="3" width="6" height="18"/></svg>
              {t("lib.title")}
            </button>
          {tabsCanScrollLeft && (
            <button className="tabs-scroll-btn tabs-scroll-btn--left" onClick={() => scrollTabsBy(-1)} aria-label="Scroll tabs left">‹</button>
          )}
          <div className="game-tabs-bar" ref={tabsBarRef} onScroll={updateTabsScrollState}>
            {(() => {
              const seenGroups = new Set<string>();
              return Object.entries(gameHistory)
                .sort(([, a], [, b]) => b.lastPlayed - a.lastPlayed)
                .filter(([dictKey, game]) => {
                  const safeAppId = game.appId || dictKey;
                  const groupKey = getGroupKey(safeAppId);

                  const link = linkForAppId(safeAppId);
                  const isGrouped = !!link && link.appIds.length > 1;
                  const isGroupLive = isGrouped ? link!.appIds.some(id => runningAppIds.includes(id)) : runningAppIds.includes(safeAppId);

                  const shouldShow = game.pinned || isGroupLive || selectedAppId === safeAppId;

                  if (!shouldShow) return false;
                  if (seenGroups.has(groupKey)) return false;
                  seenGroups.add(groupKey);
                  return true;
                })
                .map(([dictKey, game]) => {
                  const safeAppId = game.appId || dictKey;
                  const link = linkForAppId(safeAppId);
                  const isGrouped = !!link && link.appIds.length > 1;
                  const currentDisplayName = game.customName || game.name;
                  const groupTabName = isGrouped ? (link!.name || currentDisplayName) : currentDisplayName;
                  const isGroupLive = isGrouped ? link!.appIds.some(id => runningAppIds.includes(id)) : runningAppIds.includes(safeAppId);
                  const isGroupRunning = isGrouped ? link!.appIds.some(id => runningAppIds.includes(id)) : runningAppIds.includes(safeAppId);
                  return (
                    <div key={dictKey} className={`game-tab-wrapper ${selectedAppId === safeAppId ? "active" : ""}`}>
                      <div className={`game-tab ${selectedAppId === safeAppId ? "active" : ""}`} onClick={() => handleSelectTab(safeAppId)}>
                        {isGroupLive && <span className="live-dot" title="Game is currently running"></span>}
                        {game.pinned && <span style={{ fontSize: "0.75rem", opacity: 0.8 }} title="Pinned">📌</span>}
                        <PlatformIcon platform={game.platform} size={16}/>
                        {groupTabName}
                        {isGrouped && <span title={t("link.tab_tooltip", { names: link!.appIds.map(id => gameHistory[id]?.customName || gameHistory[id]?.name || id).join(" + ") })} style={{ marginLeft: 4, opacity: 0.7 }}>🔗</span>}
                        <button className="game-tab-remove" title={isGroupRunning ? "Can't remove a game that's currently running" : `Remove "${groupTabName}" from history`} disabled={isGroupRunning} onClick={(e) => { e.stopPropagation(); handleRemoveGame({ ...game, appId: safeAppId }); }}>×</button>
                      </div>
                    </div>
                  );
              });
            })()}
          </div>
          {tabsCanScrollRight && (
            <button className="tabs-scroll-btn tabs-scroll-btn--right" onClick={() => scrollTabsBy(1)} aria-label="Scroll tabs right">›</button>
          )}
        </div>
      )}

      {appState === "WAITING" && !selectedAppId ? (
        <div className="tracking-screen">
          <LibraryDashboard
            gameHistory={gameHistory}
            gameLinks={gameLinks}
            runningAppIds={runningAppIds}
            libraryFilter={libraryFilter}
            setLibraryFilter={setLibraryFilter}
            librarySort={librarySort}
            setLibrarySort={setLibrarySort}
            librarySearch={librarySearch}
            setLibrarySearch={setLibrarySearch}
            handleSelectTab={handleSelectTab}
            onSelectAchievement={handleSelectAchievement}
            handleRemoveGame={handleRemoveGame}
            setGameHistory={setGameHistory}
            steamApiKey={apiKey}
            raCreds={raCreds}
            xboxCreds={xboxCreds}
            psnCreds={psnCreds}
            t={t}
            language={settings.language}
            completionRatings={settings.completionRatings}
          />
        </div>
      ) : isMiniMode ? (
        <div className="mini-mode-screen">
          <div className="tracking-header mini-header">
             <h2 className="game-title" style={{ fontSize: "1rem" }}>{gameName}</h2>
             <div className="progress-text" style={{ fontSize: "0.8rem" }}>{unlockedAch}/{totalAch}</div>
          </div>
          <div className="progress-bar-track mini-track"><div className="progress-bar-fill" style={{ width: totalAch > 0 ? `${(unlockedAch / totalAch) * 100}%` : "0%" }} /></div>

          <div className="mini-content-area">
             {miniTab === "ACH" && (
               <>
                 <div className="mini-ach-toggle">
                   <button className={miniAchTab === "LOCKED" ? "active" : ""} onClick={() => { setMiniAchTab("LOCKED"); if(filter === "UNLOCKED") setFilter("ALL"); }}>{t("mini.locked")}</button>
                   <button className={miniAchTab === "TRACKED" ? "active" : ""} onClick={() => setMiniAchTab("TRACKED")}>{t("mini.tracked")}</button>
                 </div>

                 {miniAchTab === "LOCKED" && (
                   <div className="mini-filters">
                    <div className="mini-filter-row">
                     <input type="text" placeholder={t("search.achievements")} value={searchQuery} onChange={e => setSearchQuery(e.target.value)} className="control-input search-input mini-search" />
                      <select value={sortOrder} onChange={e => setSortOrder(e.target.value as SortOrder)} className="control-select mini-select">
                         <option value="DEFAULT">{t("sort.api")}</option>
                         <option value="A_Z">{t("sort.az")}</option>
                         <option value="Z_A">{t("sort.za")}</option>
                         <option value="RARITY_ASC">{t("sort.rarest")}</option>
                         <option value="RARITY_DESC">{t("sort.common")}</option>
                         <option value="CHAPTER">{t("sort.chapter")}</option>
                       </select>
                      </div>
                     <div className="mini-filter-row">
                       <button className={`filter-btn mini-filter-btn filter-btn-missable ${filter === "MISSABLE" ? "active" : ""}`} onClick={() => setFilter(filter === "MISSABLE" ? "ALL" : "MISSABLE")} title="Missable">⚠️</button>
                       <button className={`filter-btn mini-filter-btn filter-btn-spoiler ${filter === "SPOILER" ? "active" : ""}`} onClick={() => setFilter(filter === "SPOILER" ? "ALL" : "SPOILER")} title="Spoiler">👁</button>
                      {steamGroupFilterOptions.length > 1 && (
                        <select
                          value={isSteamGroupFilterActive ? selectedSteamGroup : "ALL"}
                          onChange={e => setSelectedSteamGroup(e.target.value)}
                          className="control-select mini-select"
                          title={t("steamSet.filter_title", { defaultValue: "Steam achievement set" })}
                        >
                          <option value="ALL">{t("steamSet.filter_all", { defaultValue: "All Sets" })}</option>
                          {steamGroupFilterOptions.map(({ group, label, visible, unlocked }) => (
                            <option key={group.id} value={String(group.id)}>{label} ({unlocked}/{visible})</option>
                          ))}
                        </select>
                      )}
                      <select value={selectedChapter} onChange={e => setSelectedChapter(e.target.value)} className="control-select mini-select">
                         <option value="ALL">{t("chap.all")}</option>
                         {((chapterCounts["No Chapter"]?.total || 0) > 0 || selectedChapter === "No Chapter") && (
                           <option value="No Chapter">
                             {t("chap.fallback")} ({chapterCounts["No Chapter"]?.unlocked || 0}/{chapterCounts["No Chapter"]?.total || 0})
                           </option>
                         )}
                         {allKnownChaptersForDropdown.map(chap => {
                           const stats = chapterCounts[chap] || { total: 0, unlocked: 0 };
                           if (stats.total === 0 && !editMode) return null;
                           return (
                             <option key={chap} value={chap}>
                               {chap} ({stats.unlocked}/{stats.total})
                             </option>
                           );
                         })}
                       </select>
                     </div>
                   </div>
                 )}

                 {(miniAchTab === "TRACKED"
                    ? filteredAchievements.filter(a => currentGameTracked.includes(a.apiname))
                    : filteredAchievements.filter(a => !a.unlocked)
                 ).map(ach => {
                   const isHintHidden = hiddenHintsForGame.includes(ach.apiname);
                   return (
                    <div key={ach.apiname} className={`achievement-card mini-card ${ach.unlocked ? "unlocked" : ""}`}>
                        <img src={ach.unlocked ? ach.icon : ach.icongray} alt="icon" className="ach-icon mini-icon" style={{ alignSelf: "flex-start" }} />
                        <div className={`card-header-content ${ach.is_spoiler ? 'spoiler-wrap' : ''}`}>
                          <h3 className={`ach-title ${ach.unlocked ? "unlocked" : ""} ${ach.is_spoiler ? 'spoiler-blur' : ''}`} style={{ fontSize: "0.85rem", marginBottom: "4px" }}>
                            {ach.display_name}
                          </h3>
                          <p className={`ach-desc ${ach.is_spoiler ? 'spoiler-blur' : ''}`} style={{ fontSize: "0.75rem", lineHeight: "1.3" }}>
                            {ach.description}
                          </p>
                          {ach.hint && !isHintHidden && (
                            <div className={`hint-box ${ach.is_spoiler ? 'spoiler-blur' : ''}`} style={{ padding: "6px", fontSize: "0.75rem", marginTop: "6px", marginBottom: "2px" }}>
                              <span className="hint-label">💡 </span>
                              <span>{ach.hint}</span>
                            </div>
                          )}
                          <button className={`track-btn ${currentGameTracked.includes(ach.apiname) ? "tracked" : ""}`} onClick={() => handleToggleTrack(ach.apiname, ach._appId)} style={{ position: "absolute", top: 4, right: 4, padding: 2 }}><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/></svg></button>
                        </div>
                     </div>
                   );
                 })}

                 {miniAchTab === "TRACKED" && trackedAchCount === 0 && <p className="empty-state" style={{ fontSize: "0.8rem", padding: "20px 0" }}>No achievements tracked.</p>}
                 {miniAchTab === "LOCKED" && filteredAchievements.filter(a => !a.unlocked).length === 0 && <p className="empty-state" style={{ fontSize: "0.8rem", padding: "20px 0" }}>No locked achievements match your filters.</p>}
               </>
             )}

             {miniTab === "CL" && (
               <>
                 {(() => {
                   const gameData = allChecklists[selectedAppId];
                   const lists = gameData ? (gameData.collections.find(c => c.id === gameData.activeCollectionId)?.checklists || gameData.collections[0]?.checklists || []) : [];

                   if (lists.length === 0) {
                     return <p className="empty-state" style={{ fontSize: "0.8rem", padding: "20px 0" }}>No checklists available.</p>;
                   }

                   return lists.map(list => (
                     <div key={list.id}>
                        <h4 style={{ fontSize: "0.95rem", color: "var(--accent-green)", margin: "0 0 8px", borderBottom: "1px solid var(--border-color)", paddingBottom: "4px" }}>{list.title}</h4>
                        <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginBottom: "16px" }}>
                        {list.items.map(item => {
                           const embedUrl = item.videoUrl ? getYouTubeEmbedUrl(item.videoUrl) : null;
                           const isVideoOpen = expandedMiniVideoId === item.id;

                           return (
                             <div key={item.id} className={`achievement-card mini-card ${item.completed ? "unlocked" : ""}`} style={{ alignItems: "flex-start", paddingRight: "12px" }}>

                               <div onClick={() => handleToggleChecklistItem(list.id, item.id)} style={{ cursor: "pointer", fontSize: "1.1rem", flexShrink: 0, marginTop: "2px" }}>
                                 {item.completed ? "✅" : "⬜"}
                               </div>

                               {item.imageUrl && (
                                 <img src={item.imageUrl} className="ach-icon mini-icon" style={{ width: 44, height: 44, objectFit: "cover", cursor: "pointer" }} onClick={() => handleToggleChecklistItem(list.id, item.id)} />
                               )}

                               <div className="card-header-content" style={{ paddingRight: 0 }}>
                                 <h3 className="ach-title" style={{ fontSize: "0.85rem", marginBottom: "2px", cursor: "pointer", display: "inline-block" }} onClick={() => handleToggleChecklistItem(list.id, item.id)}>
                                   {item.name}
                                 </h3>

                                 {item.location && <p className="ach-desc" style={{ color: "var(--accent-yellow)", fontSize: "0.75rem", marginBottom: "2px" }}>📍 {item.location}</p>}

                                 {item.desc && (
                                   <p className="ach-desc" style={{ fontSize: "0.75rem", lineHeight: "1.35", marginTop: "4px" }}>
                                     {renderHintWithLinks(item.desc)}
                                   </p>
                                 )}

                                 {item.videoUrl && (
                                   <div style={{ marginTop: "8px" }}>
                                     <button
                                       className="btn-small"
                                       style={{ fontSize: "0.7rem", padding: "4px 8px" }}
                                       onClick={(e) => {
                                         e.stopPropagation();
                                         setExpandedMiniVideoId(isVideoOpen ? null : item.id);
                                       }}
                                     >
                                       {isVideoOpen ? t("cl.hide_video") : t("cl.watch_video")}
                                     </button>

                                     {isVideoOpen && (
                                       embedUrl ? (
                                         <div className="video-wrapper" style={{ marginTop: "8px" }}>
                                           <iframe src={embedUrl} title="Video" frameBorder="0" allowFullScreen></iframe>
                                         </div>
                                       ) : (
                                         <p style={{ fontSize: "0.75rem", color: "var(--text-muted)", marginTop: "6px" }}>
                                           {t("cl.cant_embed")}{" "}
                                           <a href="#" onClick={e => { e.preventDefault(); e.stopPropagation(); if (item.videoUrl) open(item.videoUrl); }}>{t("cl.open_externally")}</a>.
                                         </p>
                                       )
                                     )}
                                   </div>
                                 )}

                               </div>
                             </div>
                           );
                        })}
                        </div>
                     </div>
                   ));
                 })()}
               </>
             )}

             {miniTab === "GUIDE" && (
               (() => {
                 const guide = allGuides[selectedAppId];
                 if (!guide || !guide.playthroughs || guide.playthroughs.length === 0) {
                   return <p className="empty-state" style={{ fontSize: "0.8rem", padding: "20px 0" }}>No guides available.</p>;
                 }
                 const activePt = guide.playthroughs.find(p => p.id === guide.activePlaythroughId) || guide.playthroughs[0];

                 return (
                   <div style={{ paddingBottom: "12px" }}>
                     <div style={{ background: "rgba(0,0,0,0.2)", padding: "10px", borderRadius: "8px", border: "1px solid var(--border-color)", marginBottom: "16px" }}>
                       <h3 style={{ fontSize: "0.85rem", marginTop: 0, color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "1px", marginBottom: "6px" }}>Table of Contents</h3>
                       {activePt.indexes.map((idx, i) => (
                          <a key={idx.id} href={`#mini-index-${idx.id}`} style={{ display: "block", color: "var(--accent-green)", padding: "4px 0", fontSize: "0.85rem", borderBottom: "1px solid rgba(255,255,255,0.05)", textDecoration: "none" }}>{i + 1}. {idx.title}</a>
                       ))}
                     </div>

                     {activePt.indexes.map((idx, i) => (
                        <div key={idx.id} id={`mini-index-${idx.id}`} style={{ marginBottom: "24px" }}>
                          <h2 style={{ fontSize: "1.1rem", color: "var(--accent-yellow)", marginBottom: "10px" }}>{i + 1}. {idx.title}</h2>
                          <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                            {idx.blocks.map(block => {
                               const isCurrent = guide.currentProgressBlockId === block.id;
                               return (
                                 <div key={block.id} id={`mini-guided-block-${block.id}`} className={`guided-block ${isCurrent ? "is-current" : ""}`} style={{ padding: "12px", minHeight: "auto" }}>
                                   <button
                                     className="guided-set-progress-btn"
                                     style={{ top: "6px", right: "6px", padding: "2px 6px", fontSize: "0.65rem" }}
                                     onClick={() => handleSetGuideProgress(block.id)}
                                   >
                                     {isCurrent ? "You are here" : "Set Progress"}
                                   </button>
                                   <div style={{ marginTop: "18px" }}>
                                      {block.type === "text" && <div className="guided-text" style={{ fontSize: "0.85rem", lineHeight: 1.5 }}>{renderMarkdown(block.content)}</div>}
                                      {block.type === "media" && (
                                        <img src={block.content} style={{ maxWidth: "100%", borderRadius: "6px", border: "1px solid var(--border-color)" }} alt="" />
                                      )}
                                      {block.type === "achievement" && (() => {
                                        const ach = achievements.find(a => a.apiname === block.content);
                                        if (!ach) return <div style={{ color: "var(--accent-red)", fontStyle: "italic", fontSize: "0.8rem" }}>Achievement not found</div>;
                                        return (
                                          <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                                            <img src={ach.unlocked ? ach.icon : ach.icongray} style={{ width: 32, height: 32, borderRadius: "4px" }} alt=""/>
                                            <div style={{ minWidth: 0 }}>
                                              <strong style={{ fontSize: "0.85rem", color: ach.unlocked ? "var(--accent-green)" : "var(--text-main)" }}>{ach.display_name} {ach.unlocked ? "✅" : "🔒"}</strong>
                                              <div style={{ fontSize: "0.75rem", color: "var(--text-muted)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{ach.description}</div>
                                            </div>
                                          </div>
                                        )
                                      })()}
                                      {block.type === "checklist" && (() => {
                                        let foundItem: any = null;
                                        const gameData = allChecklists[selectedAppId];
                                        const lists = gameData ? gameData.collections.flatMap(c => c.checklists) : [];
                                        for (const cl of lists) {
                                          foundItem = cl.items.find(i => i.id === block.content);
                                          if (foundItem) break;
                                        }
                                        if (!foundItem) return <div style={{ color: "var(--accent-red)", fontStyle: "italic", fontSize: "0.8rem" }}>Item not found</div>;
                                        return (
                                          <div style={{ display: "flex", gap: "6px", alignItems: "center" }}>
                                            <span>{foundItem.completed ? "✅" : "⬜"}</span>
                                            {foundItem.imageUrl && <img src={foundItem.imageUrl} style={{ width: 24, height: 24, borderRadius: "4px", objectFit: "cover" }} alt=""/>}
                                            <strong style={{ fontSize: "0.85rem", color: foundItem.completed ? "var(--accent-green)" : "var(--text-main)" }}>{foundItem.name}</strong>
                                          </div>
                                        )
                                      })()}
                                   </div>
                                 </div>
                               )
                            })}
                          </div>
                        </div>
                     ))}

                     {guide.currentProgressBlockId && (
                       <button id="jump-current"
                         onClick={() => {
                           const el = document.getElementById(`mini-guided-block-${guide.currentProgressBlockId}`);
                           if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
                         }}
                         title="Jump to Current"
                       >
                         <svg viewBox="0 0 24 24" width="20" height="20" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"></circle><circle cx="12" cy="12" r="3"></circle></svg>
                       </button>
                     )}
                   </div>
                 )
               })()
             )}
          </div>

          <nav className="mini-bottom-nav">
            <button className={`mini-nav-btn ${miniTab === "ACH" ? "active" : ""}`} onClick={() => setMiniTab("ACH")}>
              <svg viewBox="0 0 24 24"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/></svg>
              {t("mini.achs")}
            </button>
            <button className={`mini-nav-btn ${miniTab === "CL" ? "active" : ""}`} onClick={() => setMiniTab("CL")}>
              <svg viewBox="0 0 24 24"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>
              {t("mini.lists")}
            </button>
            <button className={`mini-nav-btn ${miniTab === "GUIDE" ? "active" : ""}`} onClick={() => setMiniTab("GUIDE")}>
              <svg viewBox="0 0 24 24"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>
              {t("mini.guides")}
            </button>
          </nav>
        </div>
      ) : (
        <div className="tracking-screen">
          <div className="tracking-header">
            <div>
              <p className="game-label" style={{ borderColor: isSelectedGameRA ? "#f59e0b" : isSelectedGameXbox ? "#107c10" : isSelectedGamePSN ? "#00439c" : "var(--border-color)", color: isSelectedGameRA ? "#f59e0b" : isSelectedGameXbox ? "#107c10" : isSelectedGamePSN ? "#00439c" : "var(--text-muted)" }}>
                {isSelectedGameRA ? "RetroAchievements" : isSelectedGameXbox ? "Xbox Live" : isSelectedGamePSN ? "PlayStation Network" : (isSelectedGameLive ? t("status.live") : t("status.offline"))}
              </p>
              <div className="game-name-wrapper">
                {isEditingGameName ? (
                  <form onSubmit={handleSaveGameName} style={{ display: "flex", gap: "6px", alignItems: "center" }}>
                    <input
                      type="text"
                      className="edit-input"
                      value={gameNameInput}
                      onChange={e => setGameNameInput(e.target.value)}
                      autoFocus
                      style={{ fontSize: "1.1rem", fontWeight: "bold", padding: "3px 8px", width: "auto", minWidth: "220px" }}
                    />
                    <button type="submit" className="btn-small btn-small-success">{t("btn.save", { defaultValue: "Save" })}</button>
                    <button type="button" className="btn-small" onClick={() => setIsEditingGameName(false)}>{t("btn.cancel", { defaultValue: "Cancel" })}</button>
                  </form>
                ) : (
                  <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                    <h1 className="game-title">{gameName}</h1>
                    <button
                      className="icon-btn hint-visible"
                      onClick={() => { setGameNameInput(gameName); setIsEditingGameName(true); }}
                      title={t("game.rename_tooltip", { defaultValue: "Rename Game" })}
                      style={{ width: "22px", height: "22px", padding: 0 }}
                    >
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4 9.5-9.5z"/></svg>
                    </button>
                  </div>
                )}
                {hasCommunityDb !== null && (
                  <>
                    {hasCommunityDb ? (
                      <span className={`community-db-badge ${isCommunityDbDisabled ? "community-db-badge--disabled" : "community-db-badge--available"}`} title={isCommunityDbDisabled ? "Community database is currently disabled for this game." : "Hints, chapters, and community guides are available for this game."}>
                        {isCommunityDbDisabled ? "DB Disabled" : t("db.available")}
                      </span>
                    ) : (
                      <span className="community-db-badge community-db-badge--missing" title="No community database found for this game yet. You can help by submitting one!">
                        {t("db.missing")}
                      </span>
                    )}
                    {hasCommunityDb && (
                      <button
                        className={`icon-btn hint-visible ${isCommunityDbDisabled ? "icon-btn--db-toggle disabled" : ""}`}
                        onClick={handleToggleCommunityDb}
                        title={isCommunityDbDisabled ? "Enable Community Database" : "Disable Community Database"}
                        style={{ width: "22px", height: "22px", padding: 0, marginLeft: "4px" }}
                      >
                        {isCommunityDbDisabled ? (
                          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M4.5 4.5 3 6v12c0 1.66 4 3 9 3 2.5 0 4.7-.67 6.2-1.74M21 15V6c0-1.66-4-3-9-3-2.1 0-4 .3-5.4.8" />
                            <path d="M3 12c0 1.66 4 3 9 3 1.5 0 2.9-.2 4.1-.6" />
                            <line x1="2" y1="2" x2="22" y2="22" />
                          </svg>
                        ) : (
                          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <ellipse cx="12" cy="5" rx="9" ry="3" />
                            <path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3" />
                            <path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5" />
                          </svg>
                        )}
                      </button>
                    )}
                    <button
                      className="icon-btn hint-visible"
                      onClick={handleRefreshCommunityDb}
                      title="Refresh Community Database"
                      style={{ width: "22px", height: "22px", padding: 0, marginLeft: "4px" }}
                    >
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>
                    </button>
                  </>
                )}
                {isSelectedGameRA && (() => {
                  const currentLink = linkForAppId(selectedAppId);
                  const isGrouped = !!currentLink && currentLink.appIds.length > 1;
                  return (
                    <button
                      className={`game-link-header-btn${isGrouped ? " linked" : ""}`}
                      title={isGrouped ? t("link.header_title_linked") : t("link.header_title")}
                      onClick={() => setLinkModalForAppId(selectedAppId)}
                    >
                      🔗 {isGrouped ? t("link.header_btn_linked") : t("link.header_btn")}
                    </button>
                  );
                })()}
              </div>
            </div>
            <div className="header-right">
              {isSelectedGameLive ? (
                <div className="status-indicator"><div className="status-dot unlocked"></div> {t("status.live")}</div>
              ) : (
                <div className="status-indicator" style={{ color: "var(--text-muted)" }}><div className="status-dot"></div> {t("status.offline")}</div>
              )}
              <div className="progress-text">{unlockedAch} / {totalAch} {t("status.unlocked")}</div>
            </div>
          </div>

          <div className="progress-bar-track"><div className="progress-bar-fill" style={{ width: totalAch > 0 ? `${(unlockedAch / totalAch) * 100}%` : "0%" }} /></div>

          <div className="accordion-section">
            <div className="accordion-header" onClick={() => setLinksOpen(o => !o)}>
              <span className="accordion-title">{t("accordion.shortcuts")}</span>
              <span className={`accordion-chevron ${linksOpen ? "open" : ""}`}>▼</span>
            </div>
            {linksOpen && (
              <div className="accordion-body">
                    <div className="links-row">
                      <div className="user-links-section">
                        <div className="links-header">
                          <h3>{t("sec.shortcuts")}</h3>
                          <div className="btn-group">

                            {getGroupAppIds(selectedAppId).map(id => (
                              <div key={id} style={{ display: "flex", gap: "6px", alignItems: "center", borderLeft: getGroupAppIds(selectedAppId).length > 1 ? "1px solid var(--border-color)" : "none", paddingLeft: getGroupAppIds(selectedAppId).length > 1 ? "8px" : "0" }}>
                                {getGroupAppIds(selectedAppId).length > 1 && <span style={{ fontSize: "0.75rem", color: "var(--text-muted)", fontWeight: "bold" }} title={id}>{gameHistory[id]?.customName || gameHistory[id]?.name}:</span>}
                                <button onClick={() => handleExportJSON(id)} className="btn-small btn-small-success">{t("btn.json")}</button>
                                <button onClick={() => handleExportHTML(id)} className="btn-small btn-small-success">{t("btn.html")}</button>
                              </div>
                            ))}
                          </div>
                        </div>
                        <div className="links-list">
                          {currentGameLinks.map(link => (
                            <div key={link.id} className="user-link-item">
                              <a href="#" onClick={(e) => { e.preventDefault(); if (link.url) open(link.url); }} className="user-link">🔗 {link.title}</a>
                              <button onClick={async () => { const updatedLinks = userLinks.filter(l => l.id !== link.id); setUserLinks(updatedLinks); await invoke("save_user_links", { data: JSON.stringify(updatedLinks) }); }} className="btn-remove-link">✕</button>
                            </div>
                          ))}
                        </div>
                        <form onSubmit={async (e) => { e.preventDefault(); if (!linkTitle || !linkUrl) return; const newLink: UserLink = { id: Date.now().toString(), appId: selectedAppId, title: linkTitle, url: linkUrl }; const updatedLinks = [...userLinks, newLink]; setUserLinks(updatedLinks); setLinkTitle(""); setLinkUrl(""); await invoke("save_user_links", { data: JSON.stringify(updatedLinks) }); }} className="add-link-form">
                          <input type="text" placeholder={t("input.title")} value={linkTitle} onChange={e => setLinkTitle(e.target.value)} />
                          <input type="url" placeholder={t("input.url")} value={linkUrl} onChange={e => setLinkUrl(e.target.value)} />
                          <button type="submit" className="btn-add-link">{t("btn.add")}</button>
                        </form>
                      </div>

                      {editMode && (
                        <div className="user-links-section chapter-manager-section">
                          <div className="links-header"><h3>{t("sec.chapters")}</h3></div>
                          <div style={{ display: "flex", flexDirection: "column", gap: "6px", marginBottom: "12px", maxHeight: "150px", overflowY: "auto", paddingRight: "4px" }}>
                            {currentGameChapters.length === 0 && <span style={{ color: "var(--text-muted)", fontSize: "0.8rem", fontStyle: "italic" }}>{t("sec.no_chapters")}</span>}
                            {currentGameChapters.map((chap, i) => (
                              <div key={i} style={{ display: "flex", alignItems: "center", gap: "6px", background: "rgba(255,255,255,0.03)", padding: "4px 8px", borderRadius: "4px", border: "1px solid var(--border-color)" }}>
                                <span style={{ color: "var(--accent-green)", fontWeight: "bold", fontSize: "0.8rem", width: "20px" }}>{i + 1}.</span>
                                {editingChapterIndex === i ? (
                                  <input
                                    autoFocus
                                    className="edit-input"
                                    style={{ flex: 1, padding: "2px 6px", fontSize: "0.85rem" }}
                                    value={editingChapterValue}
                                    onChange={e => setEditingChapterValue(e.target.value)}
                                    onBlur={commitRenameChapter}
                                    onKeyDown={e => {
                                      if (e.key === "Enter") { e.preventDefault(); commitRenameChapter(); }
                                      if (e.key === "Escape") { e.preventDefault(); cancelRenameChapter(); }
                                    }}
                                  />
                                ) : (
                                  <span style={{ flex: 1, fontSize: "0.85rem", cursor: "text" }} onDoubleClick={() => startRenameChapter(i)} title={t("chap.rename_hint", "Double-click to rename")}>{chap}</span>
                                )}
                                <button className="btn-remove-link" onClick={() => startRenameChapter(i)} title={t("chap.rename", "Rename chapter")} disabled={editingChapterIndex === i}>✎</button>
                                <button className="btn-remove-link" onClick={() => handleMoveChapter(i, -1)} disabled={i === 0}>↑</button>
                                <button className="btn-remove-link" onClick={() => handleMoveChapter(i, 1)} disabled={i === currentGameChapters.length - 1}>↓</button>
                                <button className="btn-remove-link" onClick={() => handleRemoveChapter(i)} style={{ marginLeft: "4px" }}>✕</button>
                              </div>
                            ))}
                          </div>
                          <form onSubmit={handleAddChapter} className="add-link-form">
                            <input type="text" placeholder={t("input.new_chapter")} value={newChapterInput} onChange={e => setNewChapterInput(e.target.value)} />
                            <button type="submit" className="btn-add-link">{t("btn.add_chapter")}</button>
                          </form>
                        </div>
                      )}

                      {sessionUnlocks.length > 0 && isSelectedGameLive && (
                        <div className="user-links-section session-log">
                          <div className="links-header"><h3>{t("sec.session")} ({sessionUnlocks.length})</h3></div>
                          <div className="session-list">
                            {sessionUnlocks.map((u, i) => (
                              <div key={i} className="session-item"><img src={u.ach.icon} alt="icon" /><div><span className="time">{u.time}</span><p>{u.ach.display_name}</p></div></div>
                            ))}
                          </div>
                        </div>
                      )}

                      {communityLinks.length > 0 && (
                        <div className="user-links-section community-links-section">
                          <div className="links-header"><h3>{t("sec.guides")}</h3></div>
                          <div className="links-list">
                            {communityLinks.map((link, i) => (
                              <div key={i} className="user-link-item"><a href="#" onClick={(e) => { e.preventDefault(); if (link.url) open(link.url); }} className="user-link">🔗 {link.title}</a></div>
                            ))}
                          </div>
                        </div>
                      )}
                  </div>
                </div>
            )}
          </div>

          <div className="inner-tabs-container">
            <button
              className={`inner-tab ${innerTab === "ACHIEVEMENTS" ? "active" : ""}`}
              onClick={() => setInnerTab("ACHIEVEMENTS")}
            >
              {t("tab.achievements")}
            </button>
            <button
              className={`inner-tab ${innerTab === "CHECKLISTS" ? "active" : ""}`}
              onClick={() => setInnerTab("CHECKLISTS")}
            >
              {t("tab.checklists")}
            </button>
            <button
              className={`inner-tab ${innerTab === "GUIDE" ? "active" : ""}`}
              onClick={() => setInnerTab("GUIDE")}
            >
              {t("tab.guide")}
            </button>
          </div>

          {innerTab === "ACHIEVEMENTS" && (
            <>
              {totalAch > 0 && (
                <div className="accordion-section">
                  <div className="accordion-header" onClick={() => setStatsOpen(o => !o)}>
                    <span className="accordion-title">{t("accordion.stats")}</span>
                    <span className={`accordion-chevron ${statsOpen ? "open" : ""}`}>▼</span>
                  </div>
                  {statsOpen && (
                    <div className="accordion-body" style={{ paddingTop: 0 }}>
                      <div className="stats-dashboard">
                        <div className="stat-card"><span className="stat-label">{t("stat.avgCompletion")}</span><span className="stat-value">{averagePercent}%</span></div>
                        <CompletionStatCard rating={displayCompletion} t={t} />
                        {steamGroupStats.length > 1 && (
                          <SteamSetsStatCard
                            sets={steamGroupStats}
                            activeId={isSteamGroupFilterActive ? selectedSteamGroup : "ALL"}
                            onSelect={id => setSelectedSteamGroup(prev => prev === id ? "ALL" : id)}
                            t={t}
                          />
                        )}
                        {isSelectedGameRA && totalPoints > 0 && (
                          <div className="stat-card">
                            <span className="stat-label">{t("stat.raPoints")}</span>
                            <span className="stat-value" style={{ fontSize: "1rem" }}>
                              <span style={{ color: "var(--accent-yellow)" }}>{earnedPoints}</span>
                              <span style={{ color: "var(--text-muted)", fontWeight: 400 }}> / {totalPoints}</span>
                            </span>
                            <span className="stat-label" style={{ marginTop: "4px", fontSize: "0.72rem" }}>
                              {t("stat.trueRatio")} <span style={{ color: "var(--accent-yellow)" }}>{earnedTruePoints}</span>
                              <span style={{ color: "var(--text-muted)" }}> / {totalTruePoints}</span>
                            </span>
                          </div>
                        )}
                        {isSelectedGameXbox && totalGamerscore > 0 && (
                          <div className="stat-card">
                            <span className="stat-label">{t("stat.xboxGamerscore")}</span>
                            <span className="stat-value" style={{ fontSize: "1rem" }}>
                              <span style={{ color: "#107c10" }}>{earnedGamerscore}</span>
                              <span style={{ color: "var(--text-muted)", fontWeight: 400 }}> / {totalGamerscore}</span>
                            </span>
                          </div>
                        )}
                        <div className="stat-card rarity-distribution">
                          <span className="stat-label">{t("stat.rarityDist")}</span>
                          <div className="rarity-bars">
                            <div title={`Common (40%+)`} style={{ flex: rarityBreakdown.C, background: "#a1a1aa" }}></div>
                            <div title={`Uncommon (20%+)`} style={{ flex: rarityBreakdown.U, background: "#60a5fa" }}></div>
                            <div title={`Rare (10%+)`} style={{ flex: rarityBreakdown.R, background: "#c084fc" }}></div>
                            <div title={`Very Rare (5%+)`} style={{ flex: rarityBreakdown.VR, background: "#f59e0b" }}></div>
                            <div title={`Ultra Rare (<5%)`} style={{ flex: rarityBreakdown.UR, background: "#ef4444" }}></div>
                          </div>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {isProfilePrivate && <div className="privacy-warning">⚠️ {t("ach.privacy_warning")}</div>}

              {isSelectedGamePSN && psnAuthError && (
                <div className="privacy-warning">
                  ⚠️ Your PSN session has expired. Showing your last saved progress — nothing will update until you{" "}
                  <a href="#" onClick={(e) => { e.preventDefault(); setShowPsnReauthModal(true); }} style={{ color: "inherit", textDecoration: "underline" }}>
                    reconnect your PSN account
                  </a>.
                </div>
              )}

              {getGroupAppIds(selectedAppId).length > 1 && (
                <div className="filter-btns" style={{ marginBottom: "8px" }}>
                  <button className={`filter-btn ${selectedSetFilter === "ALL" ? "active" : ""}`} onClick={() => setSelectedSetFilter("ALL")}>All Sets</button>
                  {getGroupAppIds(selectedAppId).map(id => (
                    <button key={id} className={`filter-btn ${selectedSetFilter === id ? "active" : ""}`} onClick={() => setSelectedSetFilter(id)}>
                      {gameHistory[id]?.customName || gameHistory[id]?.name || id}
                    </button>
                  ))}
                </div>
              )}

              {editMode && (
                <CompletionRatingEditor
                  value={displayCompletion}
                  isOverridden={!!localCompletion}
                  onChange={handleSetCompletionRating}
                  t={t}
                />
              )}

              <div className="controls-container">
<div className="filter-bar">
    <div className="filter-btns">
      <button className={`filter-btn ${filter === "ALL" ? "active" : ""}`} onClick={() => setFilter("ALL")}>{t("filter.all")} ({totalAch})</button>
      <button className={`filter-btn ${filter === "LOCKED" ? "active" : ""}`} onClick={() => setFilter("LOCKED")}>{t("filter.locked")} ({lockedAch})</button>
      <button className={`filter-btn ${filter === "UNLOCKED" ? "active" : ""}`} onClick={() => setFilter("UNLOCKED")}>{t("filter.unlocked")} ({unlockedAch})</button>
      <button className={`filter-btn ${filter === "TRACKED" ? "active" : ""}`} onClick={() => setFilter("TRACKED")}>{t("filter.tracked")} ({trackedAchCount})</button>
      <button className={`filter-btn filter-btn-missable ${filter === "MISSABLE" ? "active" : ""} ${missableAchCount > 0 ? "has-items" : ""}`} onClick={() => setFilter("MISSABLE")}>{t("filter.missable")} {missableAchCount > 0 && <span className="filter-badge">{missableAchCount}</span>}</button>
      <button className={`filter-btn filter-btn-spoiler ${filter === "SPOILER" ? "active" : ""} ${spoilerAchCount > 0 ? "has-items" : ""}`} onClick={() => setFilter("SPOILER")}>{t("filter.spoilers")} {spoilerAchCount > 0 && <span className="filter-badge filter-badge-spoiler">{spoilerAchCount}</span>}</button>
      <button className={`filter-btn guided-toggle ${guidedMode ? "active" : ""}`} onClick={() => setGuidedMode(!guidedMode)}>{guidedMode ? t("filter.guidedOn") : t("filter.guided")}</button>
    </div>

    <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
      <button
        onClick={() => setEditMode(!editMode)}
        className={`btn-small ${editMode ? "btn-small-danger" : ""}`}
        style={{ display: "flex", alignItems: "center", gap: "6px", padding: "6px 12px", height: "36px" }}
      >
        {editMode ? (
          <>{t("btn.close_edit", "Close Edit")}</>
        ) : (
          <>
            <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4 9.5-9.5z"/></svg>
            {t("btn.edit_db", "Edit DB")}
          </>
        )}
      </button>

      <button
        onClick={() => handleCreatePR(prTargetAppId)}
        className="btn-small btn-small-success"
        style={{ display: "flex", alignItems: "center", gap: "6px", padding: "6px 12px", height: "36px" }}
        title={prTargetHasDb ? t("btn.edit_pr_tooltip", "Propose changes to this game's existing database") : t("btn.pr_tooltip", "Create a database for this game")}
      >
        <GitHubIcon size={12}/> {prTargetHasDb ? t("btn.edit_pr", "Edit PR") : t("btn.pr", "Create PR")}
      </button>

      {steamGroupFilterOptions.length > 1 && (
        <select
          value={isSteamGroupFilterActive ? selectedSteamGroup : "ALL"}
          onChange={e => setSelectedSteamGroup(e.target.value)}
          className="control-select"
          style={{ height: "36px" }}
          title={t("steamSet.filter_title", { defaultValue: "Steam achievement set" })}
        >
          <option value="ALL">{t("steamSet.filter_all", { defaultValue: "All Sets" })}</option>
          {steamGroupFilterOptions.map(({ group, label, visible, unlocked }) => (
            <option key={group.id} value={String(group.id)}>{label} ({unlocked}/{visible})</option>
          ))}
        </select>
      )}

      <select value={selectedChapter} onChange={e => setSelectedChapter(e.target.value)} className="control-select" style={{ height: "36px" }}>
        <option value="ALL">{t("chap.all")}</option>
        {((chapterCounts["No Chapter"]?.total || 0) > 0 || selectedChapter === "No Chapter") && (
          <option value="No Chapter">
            {t("chap.fallback")} ({chapterCounts["No Chapter"]?.unlocked || 0}/{chapterCounts["No Chapter"]?.total || 0})
          </option>
        )}
        {allKnownChaptersForDropdown.map((chap) => {
          const stats = chapterCounts[chap] || { total: 0, unlocked: 0 };
          if (stats.total === 0 && !editMode) return null;
          return <option key={chap} value={chap}>{chap} ({stats.unlocked}/{stats.total})</option>;
        })}
      </select>
    </div>
  </div>

            <div className="search-sort-bar">
                  <input type="text" placeholder={t("search.achievements")} value={searchQuery} onChange={e => setSearchQuery(e.target.value)} className="control-input search-input" />
                  <select id="grid-control"
                    value={settings.gridColumns || 2}
                    onChange={e => {
                        const cols = Number(e.target.value);
                        saveSettings({...settingsRef.current, gridColumns: cols});
                    }}
                    className="control-select"
                    title="Grid Columns"
                  >
                    <option value={2}>2 Cols</option>
                    <option value={3}>3 Cols</option>
                    <option value={4}>4 Cols</option>
                    <option value={5}>5 Cols</option>
                  </select>
                  <select value={sortOrder} onChange={e => setSortOrder(e.target.value as SortOrder)} className="control-select">
                    <option value="DEFAULT">{t("sort.api")}</option>
                    <option value="A_Z">{t("sort.az")}</option>
                    <option value="Z_A">{t("sort.za")}</option>
                    <option value="RARITY_ASC">{t("sort.rarest")}</option>
                    <option value="RARITY_DESC">{t("sort.common")}</option>
                    <option value="CHAPTER">{t("sort.chapter")}</option>
                  </select>
                </div>
              </div>

              {missableAlertAchs.length > 0 && !missableAlertDismissed && (
                <div className="missable-alert">
                  <div className="missable-alert-left">
                    <span className="missable-alert-icon">⚠️</span>
                    <div>
                      <strong className="missable-alert-title">{missableAlertAchs.length === 1 ? "1 missable achievement" : `${missableAlertAchs.length} missable achievements`} in {selectedChapter}!</strong>
                      <p className="missable-alert-sub">{missableAlertAchs.map(a => a.display_name).join(", ")} — don't progress before unlocking!</p>
                    </div>
                  </div>
                  <div className="missable-alert-actions">
                    <button className="missable-alert-btn" onClick={() => { setFilter("MISSABLE"); setMissableAlertDismissed(true); }}>Show them</button>
                    <button className="missable-alert-dismiss" onClick={() => setMissableAlertDismissed(true)} title="Dismiss">✕</button>
                  </div>
                </div>
              )}

              <div className="achievement-list" style={{ '--grid-cols': settings.gridColumns || 2 } as React.CSSProperties}>
                {filteredAchievements.map((ach) => (
                  <AchievementCard
                    key={`${ach._appId || selectedAppId}-${ach.apiname}`}
                    ach={ach}
                    achievements={displayedAchievements}
                    isTracked={isAchievementTracked(ach)}
                    isHintHidden={isAchievementHintHidden(ach)}
                    editMode={editMode}
                    localOrOfficialEditData={allLocalEdits[ach._appId || selectedAppId]?.[ach.apiname] || EMPTY_LOCAL_EDIT}
                    allKnownChaptersForDropdown={allKnownChaptersForDropdown}
                    gameName={gameName}
                    geminiApiKey={settings.geminiApiKey}
                    handleToggleTrack={(apiname) => handleToggleTrack(apiname, ach._appId)}
                    handleToggleHint={(apiname) => handleToggleHint(apiname, ach._appId)}
                    handleEdit={(apiname, field, value) => handleEdit(apiname, field, value, ach._appId)}
                    t={t}
                  />
                ))}
              </div>

              {achievements.length === 0 && !isProfilePrivate && (
                (schemaCacheRef.current[selectedAppId] && schemaCacheRef.current[selectedAppId].filter(a => !a.appIdMarker).length === 0 && selectedAppId && !isSelectedGameRA && !isSelectedGameXbox && !isSelectedGamePSN)
                  ? <div className="empty-state" style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: "8px", padding: "40px 0" }}>
                      <span>This game has no achievements.</span>
                    </div>
                  : <p className="empty-state">Loading Achievements...</p>
              )}
              {displayedAchievements.length > 0 && filteredAchievements.length === 0 && <p className="empty-state">No achievements match your filters.</p>}
            </>
          )}

          {innerTab === "CHECKLISTS" && (
            <ChecklistsPanel
              key={selectedAppId}
              appId={selectedAppId}
              gameChecklists={allChecklists[selectedAppId] || { appId: selectedAppId, activeCollectionId: null, collections: [] }}
              knownChapters={allKnownChaptersForDropdown}
              t={t}
              onChange={(newGameChecklists) => {
                const updated = { ...allChecklists, [selectedAppId]: newGameChecklists };
                setAllChecklists(updated);
                invoke("save_game_checklists", { appId: selectedAppId, data: JSON.stringify(newGameChecklists) }).catch(console.error);

                const gameProgress: Record<string, Record<string, boolean>> = { ...(checklistProgressRef.current[selectedAppId] || {}) };
                newGameChecklists.collections.forEach(col => {
                  col.checklists.forEach(list => {
                    const itemProgress: Record<string, boolean> = {};
                    list.items.forEach(item => { itemProgress[item.id] = item.completed; });
                    gameProgress[list.id] = itemProgress;
                  });
                });
                const updatedProgress = { ...checklistProgressRef.current, [selectedAppId]: gameProgress };
                setChecklistProgress(updatedProgress);
                invoke("save_game_checklist_progress", { appId: selectedAppId, data: JSON.stringify(gameProgress) }).catch(console.error);
              }}
            />
          )}

          {innerTab === "GUIDE" && (
            <GuidedModePanel
              appId={selectedAppId}
              guide={allGuides[selectedAppId] || null}
              achievements={displayedAchievements}
              checklists={allChecklists[selectedAppId] ? allChecklists[selectedAppId].collections.flatMap(c => c.checklists) : []}
              t={t}
              onChange={(updatedGuide) => {
                const newGuides = { ...allGuides, [selectedAppId]: updatedGuide };
                setAllGuides(newGuides);
                invoke("save_game_guides", { appId: selectedAppId, data: JSON.stringify(updatedGuide) }).catch(console.error);
              }}
              onToggleChecklistItem={(checklistId, itemId) => {
                handleToggleChecklistItem(checklistId, itemId);
              }}
            />
          )}

        </div>
      )}

      <CloudSyncModal isOpen={isCloudSyncOpen} onClose={() => setIsCloudSyncOpen(false)} syncConfig={syncConfig} setSyncConfig={setSyncConfig} t={t}/>
      <BackupModal isOpen={isBackupModalOpen} onClose={() => setIsBackupModalOpen(false)} t={t}/>

      {isCompanionModalOpen && (
        <div className="confirm-dialog-overlay" onClick={() => setIsCompanionModalOpen(false)}>
          <div className="confirm-dialog companion-modal" onClick={e => e.stopPropagation()}>
            <h3 className="confirm-dialog-title" style={{ textAlign: "center", marginBottom: "8px" }}>{t("companion.title")}</h3>

            {isCompanionOpen ? (
              <>
                <p className="confirm-dialog-message" style={{ textAlign: "center", marginBottom: "16px" }}>
                  {t("companion.scan_desc")} <br/>
                  <span style={{ fontSize: "0.8rem", opacity: 0.8 }}>{t("companion.wifi_warning")}</span>
                </p>

                <div className="qr-code-container" style={{ marginBottom: "16px" }}>
                  {companionUrl ? (
                    <QRCode value={companionUrl} size={160} bgColor="#ffffff" fgColor="#000000" />
                  ) : (
                    <div className="qr-code-placeholder">{t("companion.generating")}</div>
                  )}
                </div>

                <div className="companion-url-row">
                  <input type="text" readOnly value={companionUrl} className="edit-input" onClick={e => (e.target as HTMLInputElement).select()} />
                  <button className="btn-small btn-small-success" onClick={() => { navigator.clipboard.writeText(companionUrl); toast.success(t("companion.url_copied")); }}>{t("companion.copy")}</button>
                </div>
              </>
            ) : (
              <div style={{ padding: "30px 0", textAlign: "center", color: "var(--text-muted)" }}>
                <p>{t("companion.offline_desc")}</p>
                <p style={{ fontSize: "0.8rem", marginTop: "4px" }}>{t("companion.turn_on_desc")}</p>
              </div>
            )}

            <div style={{ width: "100%", background: "rgba(0,0,0,0.2)", padding: "12px", borderRadius: "8px", border: "1px solid var(--border-color)", marginBottom: "16px" }}>
              <label style={{ display: "flex", justifyContent: "space-between", alignItems: "center", cursor: "pointer", fontSize: "0.85rem", marginBottom: "12px" }}>
                <span><strong>{t("companion.server_status")}</strong> ({isCompanionOpen ? t("companion.online") : t("companion.offline")})</span>
                <input
                  type="checkbox"
                  checked={isCompanionOpen}
                  onChange={(e) => {
                    if (e.target.checked) handleStartCompanion(true);
                    else handleStopCompanion();
                  }}
                  style={{ width: "18px", height: "18px", accentColor: "var(--accent-green)", cursor: "pointer" }}
                />
              </label>

              <label style={{ display: "flex", justifyContent: "space-between", alignItems: "center", cursor: "pointer", fontSize: "0.85rem" }}>
                <span>{t("companion.auto_start")}</span>
                <input
                  type="checkbox"
                  checked={settings.companionAutoStart || false}
                  onChange={(e) => {
                    const newVal = e.target.checked;
                    saveSettings({ ...settingsRef.current, companionAutoStart: newVal });
                  }}
                  style={{ width: "18px", height: "18px", accentColor: "var(--accent-green)", cursor: "pointer" }}
                />
              </label>
            </div>

            <p style={{ fontSize: "0.75rem", color: "var(--text-muted)", marginBottom: "16px", textAlign: "center" }}>
              {t("companion.bg_warning")}
            </p>

            <div className="confirm-dialog-actions" style={{ justifyContent: "center" }}>
              <button className="confirm-dialog-btn cancel" onClick={() => setIsCompanionModalOpen(false)}>{t("companion.close")}</button>
            </div>
          </div>
        </div>
      )}

      {prNotice && (
        <div className="pr-notice-overlay" role="dialog" aria-modal="true">
          <div className="pr-notice">
            <div className="pr-notice-icon">
              <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg>
            </div>
            <h2 className="pr-notice-title">{t("pr.notice_title", "Copied to clipboard!")}</h2>
            <p className="pr-notice-sub">
              {prNotice.mode === "edit"
                ? t("pr.notice_sub_edit", "This game already has a database. GitHub will open its edit page:")
                : t("pr.notice_sub_new", "This game has no database yet. GitHub will open a new file page:")}
            </p>
            <ol className="pr-notice-steps">
              {prNotice.mode === "edit" ? (
                <>
                  <li>{t("pr.step_edit_select", "Click inside the editor and select everything with Ctrl+A.")}</li>
                  <li>{t("pr.step_edit_paste", "Paste your data over it with Ctrl+V.")}</li>
                </>
              ) : (
                <li>{t("pr.step_new_paste", "Click inside the empty editor and paste your data with Ctrl+V.")}</li>
              )}
              <li>{t("pr.step_commit", "Click \"Commit changes...\", then \"Propose changes\".")}</li>
              <li>{t("pr.step_pr", "On the next page, click \"Create pull request\".")}</li>
            </ol>
            <p className="pr-notice-signin">{t("pr.step_signin", "You need to be signed in to GitHub.")}</p>
            <div className="pr-notice-progress">
              <div key={prNotice.url} className="pr-notice-progress-fill" style={{ animationDuration: `${PR_NOTICE_SECONDS}s` }} />
            </div>
            <p className="pr-notice-countdown">{t("pr.opening_in", { count: prNoticeSeconds, defaultValue: "Opening GitHub in {count}..." })}</p>
            <div className="pr-notice-actions">
              <button className="btn-small" onClick={() => setPrNotice(null)}>{t("pr.cancel", "Cancel")}</button>
              <button className="btn-small btn-small-success" onClick={openPrNoticeUrl}>
                <GitHubIcon size={12}/> {t("pr.open_now", "Open GitHub now")}
              </button>
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog isOpen={!!pendingRemoveGame} title="Remove Game" message={pendingRemoveGame ? `Remove "${pendingRemoveGame.customName || pendingRemoveGame.name}" from your history?` : ""} confirmLabel="Remove" onConfirm={confirmRemoveGame} onCancel={() => setPendingRemoveGame(null)} />
    </div>
  );
}

export default App;