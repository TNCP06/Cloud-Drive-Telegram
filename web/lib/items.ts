import "server-only";
import { db } from "./db";
import { sqliteToMs } from "./format";
import { tagColorKey } from "./kinds";
import { parseMediaQuality, parseTitle } from "./version";
import { buildScopeKey, DRIVE_PAGE_SIZE } from "./driveScope";
import type {
  DriveCounts,
  DriveFile,
  DriveScopeResponse,
  DriveShell,
  DriveSpace,
  DriveView,
  Folder,
  FolderStat,
  Kind,
  Tag,
} from "./types";

export { buildScopeKey, DRIVE_PAGE_SIZE };

export interface DriveQueryOptions {
  space?: DriveSpace;
  view?: DriveView;
  folderId?: number | null;
  tagId?: number | null;
  query?: string;
  sort?: string;
  sortOrder?: "asc" | "desc";
  offset?: number;
  limit?: number;
}

function recentCutoffText(): string {
  return new Date(Date.now() - 14 * 86400000).toISOString().slice(0, 19).replace("T", " ");
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, "\\$&");
}

function buildOrderBy(sort = "modified", sortOrder: "asc" | "desc" = "desc"): string {
  const dir = sortOrder === "asc" ? "ASC" : "DESC";
  switch (sort) {
    case "watched":
      return `wh.watched_at ${dir} NULLS LAST, i.id ${dir}`;
    case "added":
      return `i.date_added ${dir}, i.id ${dir}`;
    case "name":
      return `lower(i.title) ${dir}, i.id ${dir}`;
    case "size":
      return `i.total_size ${dir}, i.id ${dir}`;
    case "kind":
      return `i.kind ${dir}, lower(i.title) ASC, i.id ${dir}`;
    case "modified":
    default:
      return `i.updated_at ${dir}, i.id ${dir}`;
  }
}

function mapItemRow(r: Record<string, unknown>): DriveFile {
  const id = Number(r.id);
  const name = String(r.title);
  const kind = String(r.kind) as Kind;
  const deletedAt = r.deleted_at ? sqliteToMs(String(r.deleted_at)) : null;
  const folderId = r.folder_id != null ? Number(r.folder_id) : null;
  let family = name;
  let familyKey = String(r.slug);
  let version: string | null = null;
  let quality: number | null = null;
  let qualityLabel: string | null = null;

  if (kind === "archive") {
    const tp = parseTitle(name);
    family = tp.family;
    familyKey = tp.familyKey;
    version = tp.version;
  } else if (kind === "media") {
    const qp = parseMediaQuality(name, folderId, String(r.slug));
    family = qp.family;
    familyKey = qp.familyKey;
    version = qp.version;
    quality = qp.quality;
    qualityLabel = qp.qualityLabel;
  }

  const tagIdsRaw = r.tag_ids ? String(r.tag_ids) : "";
  const tags = tagIdsRaw
    ? tagIdsRaw
        .split(",")
        .map((x) => Number(x))
        .filter((n) => Number.isFinite(n) && n > 0)
    : [];

  const thumbLen = r.thumb_len != null ? Number(r.thumb_len) : null;
  const thumbSource = r.thumb_source ? String(r.thumb_source).slice(0, 1) : "t";
  const watch =
    r.wh_watched_at != null
      ? {
          partId: r.wh_part_id != null ? Number(r.wh_part_id) : null,
          positionSec: Number(r.wh_position_sec ?? 0),
          durationSec: Number(r.wh_duration_sec ?? 0),
          completed: Number(r.wh_completed ?? 0) === 1,
          watchedAt: sqliteToMs(String(r.wh_watched_at)),
        }
      : null;

  return {
    id,
    slug: String(r.slug),
    name,
    kind,
    size: Number(r.total_size),
    parts: Number(r.total_parts),
    modified: sqliteToMs(String(r.updated_at)),
    added: sqliteToMs(String(r.date_added)),
    tags,
    starred: Number(r.is_favorite) === 1,
    trashed: deletedAt != null,
    deletedAt,
    thumb: thumbLen != null ? `/api/thumb/${id}?v=${thumbSource}${thumbLen}` : null,
    firstPartId: r.first_part_id != null ? Number(r.first_part_id) : null,
    fileName: r.first_file_name != null ? String(r.first_file_name) : null,
    family,
    familyKey,
    version,
    quality,
    qualityLabel,
    folderId,
    watch,
  };
}

const ITEM_ENRICH_TAIL = `,
          item_tags_agg AS (
            SELECT it.item_id, string_agg(it.tag_id::text, ',') AS tag_ids
            FROM item_tags it
            JOIN matched m ON m.id = it.item_id
            GROUP BY it.item_id
          ),
          first_part AS (
            SELECT DISTINCT ON (p.item_id) p.item_id, p.id AS part_id, p.file_name
            FROM parts p
            JOIN matched m ON m.id = p.item_id
            ORDER BY p.item_id, p.channel_msg_id ASC
          ),
          cover_thumb AS (
            SELECT DISTINCT ON (p.item_id) p.item_id, t.source, octet_length(t.data) AS tlen
            FROM parts p
            JOIN matched m ON m.id = p.item_id
            JOIN thumbnails t ON t.part_id = p.id
            ORDER BY p.item_id, p.channel_msg_id ASC
          )
          SELECT m.*,
                 ita.tag_ids,
                 fp.part_id AS first_part_id,
                 fp.file_name AS first_file_name,
                 ct.source AS thumb_source,
                 ct.tlen AS thumb_len
          FROM matched m
          LEFT JOIN item_tags_agg ita ON ita.item_id = m.id
          LEFT JOIN first_part fp ON fp.item_id = m.id
          LEFT JOIN cover_thumb ct ON ct.item_id = m.id`;

function computeFolderStats(
  folders: Folder[],
  directCounts: Map<number, number>
): Record<number, FolderStat> {
  const activeFolders = folders.filter((f) => !f.trashed);
  const childrenMap = new Map<number, number[]>();
  for (const f of activeFolders) {
    if (f.parentId != null) {
      const arr = childrenMap.get(f.parentId);
      if (arr) arr.push(f.id);
      else childrenMap.set(f.parentId, [f.id]);
    }
  }

  const memo = new Map<number, FolderStat>();
  const compute = (id: number): FolderStat => {
    const cached = memo.get(id);
    if (cached) return cached;
    const kids = childrenMap.get(id) ?? [];
    const directItemCount = directCounts.get(id) ?? 0;
    const res: FolderStat = {
      items: directItemCount,
      subfolders: kids.length,
      directItems: directItemCount,
      directSubfolders: kids.length,
    };
    memo.set(id, res);
    for (const k of kids) {
      const s = compute(k);
      res.items += s.items;
      res.subfolders += s.subfolders;
    }
    return res;
  };

  for (const f of activeFolders) compute(f.id);
  return Object.fromEntries(memo.entries());
}

/**
 * Lightweight metadata shell for a drive space: folders (with recursive counts), active tags,
 * sidebar badge counts, and storage breakdown. Computed via SQL aggregates so even a
 * 100k-item library produces a tiny (<20 KB) payload without stale cache windows.
 */
export function getDriveShell(space: DriveSpace = "main"): Promise<DriveShell> {
  return fetchDriveShell(space);
}

async function fetchDriveShell(space: DriveSpace): Promise<DriveShell> {
  const priv = space === "private" ? 1 : 0;
  const cutoff = recentCutoffText();

  const [foldersRs, folderCountsRs, countsRs, tagsRs, untaggedRs, watchedCountRs, continueRs] = await Promise.all([
    db.execute({
      sql: "SELECT id, name, parent_id, created_at, updated_at, deleted_at FROM folders WHERE is_private = ? ORDER BY lower(name)",
      args: [priv],
    }),
    db.execute({
      sql: "SELECT folder_id, COUNT(*)::int AS cnt FROM items WHERE is_private = ? AND deleted_at IS NULL AND folder_id IS NOT NULL GROUP BY folder_id",
      args: [priv],
    }),
    db.execute({
      sql: `SELECT
              COUNT(*) FILTER (WHERE deleted_at IS NULL)::int AS all_count,
              COUNT(*) FILTER (WHERE deleted_at IS NULL AND updated_at > ?)::int AS recent_count,
              COUNT(*) FILTER (WHERE deleted_at IS NULL AND is_favorite = 1)::int AS starred_count,
              COUNT(*) FILTER (WHERE deleted_at IS NOT NULL)::int AS trash_count,
              COALESCE(SUM(total_size) FILTER (WHERE deleted_at IS NULL), 0) AS total_bytes
            FROM items
            WHERE is_private = ?`,
      args: [cutoff, priv],
    }),
    db.execute({
      sql: `SELECT t.id, t.name, t.color,
                   COUNT(i.id)::int AS item_count,
                   COALESCE(SUM(i.total_size), 0) AS total_bytes
            FROM tags t
            JOIN item_tags it ON it.tag_id = t.id
            JOIN items i ON i.id = it.item_id
            WHERE i.is_private = ? AND i.deleted_at IS NULL
            GROUP BY t.id, t.name, t.color
            ORDER BY lower(t.name)`,
      args: [priv],
    }),
    db.execute({
      sql: `SELECT COALESCE(SUM(total_size), 0) AS untagged_bytes
            FROM items i
            WHERE i.is_private = ? AND i.deleted_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM item_tags it WHERE it.item_id = i.id)`,
      args: [priv],
    }),
    db.execute({
      sql: `SELECT COUNT(*)::int AS watched_count
            FROM watch_history wh
            JOIN items i ON i.id = wh.item_id
            WHERE i.is_private = ? AND i.deleted_at IS NULL`,
      args: [priv],
    }),
    db.execute({
      sql: `WITH matched AS (
              SELECT i.id, i.slug, i.title, i.kind, i.total_parts, i.total_size,
                     i.is_favorite, i.date_added, i.updated_at, i.deleted_at, i.folder_id,
                     wh.part_id AS wh_part_id, wh.position_sec AS wh_position_sec,
                     wh.duration_sec AS wh_duration_sec, wh.completed AS wh_completed,
                     wh.watched_at AS wh_watched_at
              FROM watch_history wh
              JOIN items i ON i.id = wh.item_id
              WHERE i.is_private = ? AND i.deleted_at IS NULL
              ORDER BY wh.watched_at DESC, i.id DESC
              LIMIT 10
            )${ITEM_ENRICH_TAIL}
            ORDER BY m.wh_watched_at DESC, m.id DESC`,
      args: [priv],
    }),
  ]);

  const folders: Folder[] = foldersRs.rows.map((r) => {
    const deletedAt = r.deleted_at ? sqliteToMs(String(r.deleted_at)) : null;
    return {
      id: Number(r.id),
      name: String(r.name),
      parentId: r.parent_id != null ? Number(r.parent_id) : null,
      createdAt: sqliteToMs(String(r.created_at)),
      updatedAt: sqliteToMs(String(r.updated_at)),
      trashed: deletedAt != null,
      deletedAt,
    };
  });

  const directCounts = new Map<number, number>();
  for (const r of folderCountsRs.rows) {
    directCounts.set(Number(r.folder_id), Number(r.cnt));
  }
  const folderStats = computeFolderStats(folders, directCounts);

  const cr = countsRs.rows[0] ?? {};
  const tagCounts: Record<number, number> = {};
  const tagBytes: Record<number, number> = {};
  const tags: Tag[] = tagsRs.rows.map((r) => {
    const id = Number(r.id);
    const name = String(r.name);
    const stored = String(r.color ?? "").trim();
    tagCounts[id] = Number(r.item_count ?? 0);
    tagBytes[id] = Number(r.total_bytes ?? 0);
    return {
      id,
      name,
      color: stored || tagColorKey(name),
    };
  });

  const counts: DriveCounts = {
    all: Number(cr.all_count ?? 0),
    recent: Number(cr.recent_count ?? 0),
    watched: Number(watchedCountRs.rows[0]?.watched_count ?? 0),
    starred: Number(cr.starred_count ?? 0),
    trash: Number(cr.trash_count ?? 0),
    tags: tagCounts,
  };

  return {
    folders,
    folderStats,
    tags,
    counts,
    storage: {
      totalBytes: Number(cr.total_bytes ?? 0),
      untaggedBytes: Number(untaggedRs.rows[0]?.untagged_bytes ?? 0),
      tagBytes,
    },
    continueWatching: continueRs.rows.map(mapItemRow),
  };
}

/**
 * Fetch only the items belonging to the requested view/folder/search slice directly from
 * PostgreSQL (avoiding stale cross-process caches when Python services write to the DB).
 */
export function getDriveViewItems(opts: DriveQueryOptions = {}): Promise<DriveScopeResponse> {
  const space: DriveSpace = opts.space === "private" ? "private" : "main";
  const view: DriveView = opts.view ?? "all";
  const folderId = opts.folderId ?? null;
  const tagId = opts.tagId ?? null;
  const query = (opts.query ?? "").trim();
  const sort = opts.sort ?? "modified";
  const sortOrder: "asc" | "desc" = opts.sortOrder === "asc" ? "asc" : "desc";
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const limit = Math.max(1, Math.min(1000, Math.floor(opts.limit ?? DRIVE_PAGE_SIZE)));

  return fetchDriveViewItems({ space, view, folderId, tagId, query, sort, sortOrder, offset, limit });
}

async function fetchDriveViewItems(opts: Required<DriveQueryOptions>): Promise<DriveScopeResponse> {
  const { space, view, folderId, tagId, query, sort, sortOrder, offset, limit } = opts;
  const priv = space === "private" ? 1 : 0;
  const scopeKey = buildScopeKey({ space, view, folderId, tagId, query });
  const qLower = query.toLowerCase();

  const whereParts: string[] = ["i.is_private = ?"];
  const args: unknown[] = [priv];

  if (view === "trash") {
    whereParts.push("i.deleted_at IS NOT NULL");
    if (folderId !== null) {
      whereParts.push("i.folder_id = ?");
      args.push(folderId);
    } else if (!qLower) {
      whereParts.push(
        "(i.folder_id IS NULL OR NOT EXISTS (SELECT 1 FROM folders fd WHERE fd.id = i.folder_id AND fd.deleted_at IS NOT NULL))"
      );
    }
  } else {
    whereParts.push("i.deleted_at IS NULL");
    if (view === "starred") {
      whereParts.push("i.is_favorite = 1");
    } else if (view === "recent") {
      whereParts.push("i.updated_at > ?");
      args.push(recentCutoffText());
    } else if (view === "watched") {
      // Inner JOIN watch_history wh includes watched items across all folders.
    } else if (view === "tag") {
      if (tagId === null) {
        return { files: [], hasMore: false, totalCount: 0, scopeKey };
      }
      whereParts.push("EXISTS (SELECT 1 FROM item_tags it WHERE it.item_id = i.id AND it.tag_id = ?)");
      args.push(tagId);
    } else if (!qLower) {
      if (folderId === null) whereParts.push("i.folder_id IS NULL");
      else {
        whereParts.push("i.folder_id = ?");
        args.push(folderId);
      }
    }
  }

  if (qLower) {
    whereParts.push("lower(i.title) LIKE ? ESCAPE '\\'");
    args.push(`%${escapeLike(qLower)}%`);
  }

  const whereSql = whereParts.join(" AND ");
  const orderSql = buildOrderBy(sort, sortOrder);
  const whJoin =
    view === "watched"
      ? "JOIN watch_history wh ON wh.item_id = i.id"
      : "LEFT JOIN watch_history wh ON wh.item_id = i.id";

  const rs = await db.execute({
    sql: `WITH matched AS (
            SELECT i.id, i.slug, i.title, i.kind, i.total_parts, i.total_size,
                   i.is_favorite, i.date_added, i.updated_at, i.deleted_at, i.folder_id,
                   wh.part_id AS wh_part_id, wh.position_sec AS wh_position_sec,
                   wh.duration_sec AS wh_duration_sec, wh.completed AS wh_completed,
                   wh.watched_at AS wh_watched_at
            FROM items i
            ${whJoin}
            WHERE ${whereSql}
            ORDER BY ${orderSql}
            LIMIT ? OFFSET ?
          )${ITEM_ENRICH_TAIL}`,
    args: [...args, limit + 1, offset],
  });

  const hasMore = rs.rows.length > limit;
  const rows = hasMore ? rs.rows.slice(0, limit) : rs.rows;
  const files = rows.map(mapItemRow);

  let totalCount = offset + files.length;
  if (hasMore) {
    const cntRs = await db.execute({
      sql: `SELECT COUNT(*)::int AS total FROM items i ${
        view === "watched" ? "JOIN watch_history wh ON wh.item_id = i.id" : ""
      } WHERE ${whereSql}`,
      args,
    });
    totalCount = Number(cntRs.rows[0]?.total ?? totalCount);
  }

  return { files, hasMore, totalCount, scopeKey };
}

/**
 * Fetch one single item by ID (used when a deep-link `?preview=<id>` targets an item
 * outside the currently opened folder/page slice).
 */
export async function getDriveItemById(
  itemId: number,
  space: DriveSpace = "main"
): Promise<DriveFile | null> {
  if (!Number.isInteger(itemId) || itemId <= 0) return null;
  const priv = space === "private" ? 1 : 0;
  const rs = await db.execute({
    sql: `WITH matched AS (
            SELECT i.id, i.slug, i.title, i.kind, i.total_parts, i.total_size,
                   i.is_favorite, i.date_added, i.updated_at, i.deleted_at, i.folder_id,
                   wh.part_id AS wh_part_id, wh.position_sec AS wh_position_sec,
                   wh.duration_sec AS wh_duration_sec, wh.completed AS wh_completed,
                   wh.watched_at AS wh_watched_at
            FROM items i
            LEFT JOIN watch_history wh ON wh.item_id = i.id
            WHERE i.id = ? AND i.is_private = ?
            LIMIT 1
          )${ITEM_ENRICH_TAIL}`,
    args: [itemId, priv],
  });
  if (!rs.rows.length) return null;
  return mapItemRow(rs.rows[0]);
}
