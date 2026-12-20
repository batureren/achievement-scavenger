import { useEffect, useMemo, useState } from "react";
import { GITHUB_DB_BASE_URL } from "../constants";
import { GameHistory } from "../types";

const TREE_URL = "https://api.github.com/repos/batureren/achievement-scavenger-database/git/trees/main?recursive=1";
const STORAGE_KEY = "communityDbIndex.v1";
const LISTING_TTL_MS = 15 * 60 * 1000;
const FETCH_CONCURRENCY = 6;

interface IndexEntry {
  sha: string;
  count?: number;
}

interface StoredIndex {
  fetchedAt: number;
  files: Record<string, IndexEntry>;
}

const readStored = (): StoredIndex => {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && parsed.files && typeof parsed.files === "object") return parsed;
    }
  } catch {}
  return { fetchedAt: 0, files: {} };
};

const writeStored = (data: StoredIndex) => {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch {}
};

const countDbAchievements = (data: any): number => {
  const list = Array.isArray(data) ? data : Array.isArray(data?.achievements) ? data.achievements : [];
  return list.filter((a: any) => a && typeof a.apiname === "string" && a.apiname).length;
};

export interface CommunityDbIndex {
  dbIds: Set<string>;
  dbCounts: Record<string, number>;
  loading: boolean;
}

export function useCommunityDbIndex(gameHistory: Record<string, GameHistory>): CommunityDbIndex {
  const [index, setIndex] = useState<StoredIndex>(readStored);
  const [loading, setLoading] = useState(false);

  const idsKey = useMemo(() => Object.keys(gameHistory).sort().join("\n"), [gameHistory]);

  useEffect(() => {
    let cancelled = false;

    const run = async () => {
      const ids = idsKey ? idsKey.split("\n") : [];
      let current = readStored();

      if (Date.now() - current.fetchedAt > LISTING_TTL_MS) {
        try {
          const res = await fetch(TREE_URL);
          if (res.ok) {
            const tree = await res.json();
            const files: Record<string, IndexEntry> = {};
            for (const node of Array.isArray(tree.tree) ? tree.tree : []) {
              if (node.type !== "blob" || typeof node.path !== "string") continue;
              const match = node.path.match(/^games\/([^/]+)\.json$/);
              if (!match) continue;
              const appId = match[1];
              const prev = current.files[appId];
              files[appId] = prev && prev.sha === node.sha ? prev : { sha: node.sha };
            }
            current = { fetchedAt: Date.now(), files };
            writeStored(current);
          }
        } catch {}
      }

      if (cancelled) return;
      setIndex(current);

      const pending = ids.filter(id => current.files[id] && current.files[id].count === undefined);
      setLoading(pending.length > 0);
      if (pending.length === 0) return;

      const files = { ...current.files };
      let cursor = 0;

      const worker = async () => {
        while (!cancelled && cursor < pending.length) {
          const id = pending[cursor++];
          try {
            const res = await fetch(`${GITHUB_DB_BASE_URL}/${id}.json?v=${files[id].sha}`);
            if (res.ok) {
              files[id] = { ...files[id], count: countDbAchievements(await res.json()) };
            }
          } catch {}
        }
      };

      await Promise.all(Array.from({ length: Math.min(FETCH_CONCURRENCY, pending.length) }, worker));

      current = { ...current, files };
      writeStored(current);
      if (!cancelled) {
        setIndex(current);
        setLoading(false);
      }
    };

    run();
    return () => { cancelled = true; };
  }, [idsKey]);

  return useMemo(() => {
    const dbIds = new Set(Object.keys(index.files));
    const dbCounts: Record<string, number> = {};
    for (const [id, entry] of Object.entries(index.files)) {
      if (typeof entry.count === "number") dbCounts[id] = entry.count;
    }
    return { dbIds, dbCounts, loading };
  }, [index, loading]);
}