"""Idempotent PostgreSQL operations. Each takes a `db` client (pg_db.PgClient) as its
first arg. SQL uses `?` placeholders (the client rewrites them to psycopg `%s`)."""

import logging
import os
import re

from bot_config import OWNER_USER_ID
from tg_helpers import slugify

log = logging.getLogger("db_ops")


async def is_user_authorized(db, user_id: int) -> bool:
    if user_id == OWNER_USER_ID:
        return True
    try:
        rs = await db.execute("SELECT 1 FROM authorized_users WHERE user_id = ?", [user_id])
        return len(rs.rows) > 0
    except Exception:
        # If the table doesn't exist yet, fallback to owner-only
        return False


async def resolve_folders(db, folder_path: str, is_private=None) -> int | None:
    """Resolve (creating as needed) a 'A/B/C' path to the id of its last folder.

    A folder that is in the trash is revived on the way: we are about to put a live item
    inside it, and an item sitting in a trashed folder is invisible in the drive (the
    folder is filtered out of the listing, and the item is not at the level it renders).
    """
    parts = [p.strip() for p in folder_path.split("/") if p.strip()]
    if not parts:
        return None
    parent_id = None
    for part in parts:
        # Prefer a live folder over a trashed one with the same name at this level.
        if parent_id is None:
            if is_private is None:
                rs = await db.execute(
                    "SELECT id FROM folders WHERE name = ? AND parent_id IS NULL "
                    "ORDER BY (deleted_at IS NULL) DESC, id LIMIT 1", [part])
            else:
                rs = await db.execute(
                    "SELECT id FROM folders WHERE name = ? AND parent_id IS NULL AND is_private = ? "
                    "ORDER BY (deleted_at IS NULL) DESC, id LIMIT 1", [part, int(bool(is_private))])
        else:
            rs = await db.execute(
                "SELECT id FROM folders WHERE name = ? AND parent_id = ? "
                "ORDER BY (deleted_at IS NULL) DESC, id LIMIT 1", [part, parent_id])

        if rs.rows:
            parent_id = rs.rows[0][0]
            await db.execute(
                "UPDATE folders SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL",
                [parent_id],
            )
        else:
            # A new subfolder inherits the parent's space, so a path under a Private
            # folder never creates a Main-space folder halfway down.
            await db.execute(
                "INSERT INTO folders (name, parent_id, is_private) VALUES (?, ?, "
                "COALESCE((SELECT is_private FROM folders WHERE id = ?), ?))",
                [part, parent_id, parent_id, int(bool(is_private)) if is_private is not None else 0]
            )
            if parent_id is None:
                rs = await db.execute(
                    "SELECT id FROM folders WHERE name = ? AND parent_id IS NULL AND is_private = ?",
                    [part, int(bool(is_private)) if is_private is not None else 0],
                )
            else:
                rs = await db.execute("SELECT id FROM folders WHERE name = ? AND parent_id = ?", [part, parent_id])
            parent_id = rs.rows[0][0]
    return parent_id


async def upsert_item(db, slug, title, kind, total, set_title=True, is_private=None) -> int:
    """Upsert item by slug, return item_id.

    set_title=False → do NOT overwrite an existing title. Used for album members
    without a caption so they don't clobber the title set by a captioned member
    (album update order is not guaranteed).
    """
    original_title = title
    if "/" in original_title:
        title_parts = [p.strip() for p in original_title.split("/") if p.strip()]
        if len(title_parts) > 1:
            folder_path = "/".join(title_parts[:-1])
            title = title_parts[-1]
            folder_id = await resolve_folders(db, folder_path, is_private=is_private)
        elif len(title_parts) == 1:
            title = title_parts[0]
            folder_id = None
        else:
            title = original_title.strip(" /") or "Untitled"
            folder_id = None
    else:
        folder_id = None

    # Check if the item already exists to protect user modifications
    rs_exist = await db.execute("SELECT title, folder_id, is_private FROM items WHERE slug = ?", [slug])
    if rs_exist.rows:
        existing_title = rs_exist.rows[0][0]
        existing_folder_id = rs_exist.rows[0][1]
        existing_private = int(rs_exist.rows[0][2] or 0)
        if is_private is not None and existing_private != int(bool(is_private)):
            raise ValueError(f"Slug '{slug}' already exists in the other storage space")

        allow_overwrite = False
        if set_title:
            if existing_title == title:
                allow_overwrite = True
            elif slug.startswith("album-"):
                # Fallbacks for albums: Media YYYY-MM-DD
                if re.match(r"^Media \d{4}-\d{2}-\d{2}$", existing_title):
                    allow_overwrite = True
                else:
                    # Or check if existing title matches any of the parts' base filenames
                    parts_rs = await db.execute(
                        "SELECT file_name FROM parts WHERE item_id = (SELECT id FROM items WHERE slug = ?)",
                        [slug]
                    )
                    for row in parts_rs.rows:
                        fn = row[0]
                        if fn:
                            base_fn = os.path.splitext(os.path.basename(fn))[0]
                            if existing_title == base_fn:
                                allow_overwrite = True
                                break

        if not allow_overwrite:
            title = existing_title
            folder_id = existing_folder_id

    # A new item inherits the space (Main / Private) of the folder it lands in. Without this
    # a file indexed into a Private folder stays is_private = 0: hidden in Private (wrong
    # space) AND hidden in Main (its folder is not there), visible only under Recent.
    item_private = int(bool(is_private)) if is_private is not None else 0
    if is_private is None and folder_id is not None:
        rs_priv = await db.execute("SELECT is_private FROM folders WHERE id = ?", [folder_id])
        if rs_priv.rows:
            item_private = int(rs_priv.rows[0][0] or 0)

    await db.execute(
        """
        INSERT INTO items (slug, title, kind, total_parts, folder_id, is_private)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(slug) DO UPDATE SET
            title       = CASE WHEN ? = 1 THEN excluded.title ELSE items.title END,
            kind        = excluded.kind,
            total_parts = excluded.total_parts,
            folder_id   = CASE WHEN ? = 1 THEN excluded.folder_id ELSE items.folder_id END,
            updated_at  = now_text()
        """,
        [slug, title, kind, total, folder_id, item_private,
         1 if set_title else 0, 1 if set_title else 0],
    )
    rs = await db.execute("SELECT id FROM items WHERE slug = ?", [slug])
    return rs.rows[0][0]


async def upsert_part(db, item_id, part_number, channel_msg_id, file_name, file_size, file_id=None) -> int:
    """Upsert part by channel_msg_id (idempotency key & copy_message target). Return part_id."""
    # Check if this part already exists to get its old item_id
    old_item_id = None
    rs_exist = await db.execute("SELECT item_id FROM parts WHERE channel_msg_id = ?", [channel_msg_id])
    if rs_exist.rows:
        old_item_id = rs_exist.rows[0][0]

    await db.execute(
        """
        INSERT INTO parts (item_id, part_number, channel_msg_id,
                           file_name, file_size, file_id, uploaded_at)
        VALUES (?, ?, ?, ?, ?, ?, now_text())
        ON CONFLICT(channel_msg_id) DO UPDATE SET
            item_id     = excluded.item_id,
            part_number = excluded.part_number,
            file_name   = excluded.file_name,
            file_size   = excluded.file_size,
            file_id     = COALESCE(excluded.file_id, parts.file_id)
        """,
        [item_id, part_number, channel_msg_id, file_name, file_size, file_id],
    )
    rs = await db.execute("SELECT id FROM parts WHERE channel_msg_id = ?", [channel_msg_id])
    part_id = rs.rows[0][0]

    # Clean up old item if the part got reassigned to a different item
    if old_item_id is not None and old_item_id != item_id:
        await recompute_totals(db, old_item_id)
        # Check if the old item has 0 parts left
        rs_count = await db.execute("SELECT COUNT(*) FROM parts WHERE item_id = ?", [old_item_id])
        if rs_count.rows and rs_count.rows[0][0] == 0:
            # Delete from items (foreign keys ON DELETE CASCADE will clean up item_tags, etc.)
            await db.execute("DELETE FROM items WHERE id = ?", [old_item_id])

    return part_id


async def recompute_totals(db, item_id):
    """Sync total_size & total_parts from the existing parts rows."""
    await db.execute(
        """
        UPDATE items SET
            total_size  = (SELECT COALESCE(SUM(file_size), 0) FROM parts WHERE item_id = ?),
            total_parts = (SELECT COUNT(*) FROM parts WHERE item_id = ?),
            updated_at  = now_text()
        WHERE id = ?
        """,
        [item_id, item_id, item_id],
    )


async def sync_tags(db, item_id, tags):
    """Ensure tags exist and are linked to the item (many-to-many).

    Case-insensitive: a tag that differs from an existing one only in capitalization
    reuses that tag instead of creating a duplicate (e.g. "game" → existing "Game").
    """
    valid_names = {}
    for name in tags:
        n = (name or "").strip()
        if n:
            lower_n = n.lower()
            if lower_n not in valid_names:
                valid_names[lower_n] = n
                
    if not valid_names:
        return
        
    lower_tags = list(valid_names.keys())
    
    # The functional unique index makes this insert race-safe; one query resolves all IDs.
    await db.execute(
        "INSERT INTO tags (name) SELECT unnest(CAST(? AS text[])) ON CONFLICT DO NOTHING",
        [list(valid_names.values())]
    )

    await db.execute(
        "INSERT INTO item_tags (item_id, tag_id) "
        "SELECT ?, id FROM tags WHERE lower(name) = ANY(CAST(? AS text[])) "
        "ON CONFLICT DO NOTHING",
        [item_id, lower_tags]
    )


async def sync_album_tags(db, mgid, parsed_tags):
    """Keep tags identical across the individual items split from ONE media album.

    Albums are no longer grouped into a single multi-part item — each member is its own
    item — but the user expects them to share tags. Members of album <mgid> share the slug
    prefix ``m{mgid}-`` (see indexing.py / index_history.py), so we union this member's
    caption tags with whatever tags already landed on its siblings and re-apply that set to
    every sibling. Order-independent (the captioned member may arrive first OR last) and
    idempotent. Albums are tiny (≤10), so the N×N re-sync is cheap.
    """
    prefix = f"m{mgid}-"
    rs = await db.execute("SELECT id FROM items WHERE slug LIKE ?", [prefix + "%"])
    ids = [r[0] for r in rs.rows]
    if not ids:
        return
    album_tags = [t for t in (parsed_tags or []) if t and t.strip()]
    existing = await db.execute(
        "SELECT DISTINCT t.name FROM item_tags it "
        "JOIN tags t ON t.id = it.tag_id "
        "JOIN items i ON i.id = it.item_id "
        "WHERE i.slug LIKE ?",
        [prefix + "%"],
    )
    for r in existing.rows:
        if r[0] not in album_tags:
            album_tags.append(r[0])
    if not album_tags:
        return
    for iid in ids:
        await sync_tags(db, iid, album_tags)


async def split_media_albums(db):
    """One-shot migration: convert every multi-part MEDIA item into N single-part items
    (one per part), preserving tags (shared across the split), folder, privacy, favorite, and
    the per-part thumbnails (these key off part_id, so they follow the part automatically).

    Archives are left untouched — a multi-part archive is a real split file, not an album.
    Driven off the actual part COUNT (not the possibly-stale items.total_parts), and naturally
    idempotent: after it runs no media item has >1 part, so a re-run selects nothing.
    """
    rs = await db.execute(
        "SELECT i.id FROM items i JOIN parts p ON p.item_id = i.id "
        "WHERE i.kind = 'media' GROUP BY i.id HAVING COUNT(p.id) > 1"
    )
    album_ids = [r[0] for r in rs.rows]
    for old_id in album_ids:
        meta = await db.execute(
            "SELECT title, folder_id, is_private, is_favorite, date_added, updated_at "
            "FROM items WHERE id = ?",
            [old_id],
        )
        if not meta.rows:
            continue
        title, folder_id, is_private, is_favorite, date_added, updated_at = meta.rows[0]
        tag_rs = await db.execute(
            "SELECT t.name FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE it.item_id = ?",
            [old_id],
        )
        tag_names = [r[0] for r in tag_rs.rows]
        parts_rs = await db.execute(
            "SELECT id, channel_msg_id, file_name FROM parts WHERE item_id = ? ORDER BY channel_msg_id",
            [old_id],
        )
        for part_id, channel_msg_id, file_name in parts_rs.rows:
            base = os.path.splitext(os.path.basename(file_name))[0] if file_name else None
            new_title = (base or title or "Media").strip() or "Media"
            new_slug = f"{slugify(new_title)}-{channel_msg_id}"
            await db.execute(
                "INSERT INTO items (slug, title, kind, total_parts, total_size, is_favorite, "
                "is_private, date_added, updated_at, folder_id) "
                "VALUES (?, ?, 'media', 1, 0, ?, ?, ?, ?, ?) ON CONFLICT(slug) DO NOTHING",
                [new_slug, new_title, is_favorite, is_private, date_added, updated_at, folder_id],
            )
            new_rs = await db.execute("SELECT id FROM items WHERE slug = ?", [new_slug])
            new_id = new_rs.rows[0][0]
            # Move the part to its own item (channel_msg_id unchanged → its thumbnail follows).
            await db.execute("UPDATE parts SET item_id = ?, part_number = 1 WHERE id = ?", [new_id, part_id])
            await recompute_totals(db, new_id)
            if tag_names:
                await sync_tags(db, new_id, tag_names)
        # The old album item now has 0 parts → remove it (cascade clears its item_tags).
        await db.execute("DELETE FROM items WHERE id = ?", [old_id])
    return len(album_ids)


async def ensure_subtitles_schema(db) -> None:
    """Ensure `subtitles` table has `channel_msg_id` column for Telegram backup."""
    if db is None:
        return
    try:
        await db.execute("ALTER TABLE subtitles ADD COLUMN IF NOT EXISTS channel_msg_id BIGINT")
    except Exception:
        pass


async def ensure_watch_history_schema(db) -> None:
    """Create `watch_history` if missing so older DB volumes migrate automatically."""
    await db.execute(
        """
        CREATE TABLE IF NOT EXISTS watch_history (
            item_id      BIGINT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
            part_id      BIGINT REFERENCES parts(id) ON DELETE SET NULL,
            position_sec DOUBLE PRECISION NOT NULL DEFAULT 0,
            duration_sec DOUBLE PRECISION NOT NULL DEFAULT 0,
            completed    INTEGER NOT NULL DEFAULT 0,
            watched_at   TEXT NOT NULL DEFAULT now_text()
        )
        """
    )


async def ensure_purge_schema(db) -> None:
    """Create `purged_messages` if it is missing.

    The bot also creates it in post_init, but the watcher (and the index_history backfill it
    runs first) must not depend on that ordering: on a fresh deploy the backfill would read
    an absent table, skip nothing, and re-index everything that was purged.
    """
    await db.execute(
        """
        CREATE TABLE IF NOT EXISTS purged_messages (
            channel_msg_id BIGINT PRIMARY KEY,
            tg_deleted     INTEGER NOT NULL DEFAULT 0,
            purged_at      TEXT NOT NULL DEFAULT now_text()
        )
        """
    )


async def tombstone_messages(db, channel_msg_ids, tg_deleted: bool = False) -> None:
    """Record purged channel messages so they are never re-indexed, and (when the message
    is still on Telegram) queue them for the watcher's Telethon account to delete.

    A bot cannot delete a channel message posted by the user account — Telegram answers
    "Bad Request: message can't be deleted" — so purging used to leave the file in the
    channel while dropping its DB rows, and `index_history.py` re-indexed it on the next
    watcher start: the deleted file came back.
    """
    for msg_id in channel_msg_ids:
        await db.execute(
            "INSERT INTO purged_messages (channel_msg_id, tg_deleted) VALUES (?, ?) "
            "ON CONFLICT(channel_msg_id) DO UPDATE SET tg_deleted = "
            "GREATEST(purged_messages.tg_deleted, excluded.tg_deleted)",
            [int(msg_id), 1 if tg_deleted else 0],
        )


async def upsert_thumbnail(db, part_id, mime, data_b64, source="telegram"):
    """Store a part's cover. `source` records where the image came from ('telegram' /
    'ffmpeg' / 'manual') — the streamer's poster backfill replaces only 'telegram' ones,
    so a sharp ffmpeg frame or a hand-picked cover is never overwritten."""
    await db.execute(
        """
        INSERT INTO thumbnails (part_id, mime, data, source) VALUES (?, ?, ?, ?)
        ON CONFLICT(part_id) DO UPDATE
           SET mime = excluded.mime, data = excluded.data, source = excluded.source
         WHERE thumbnails.source <> 'manual' OR excluded.source = 'manual'
        """,
        [part_id, mime, data_b64, source],
    )
    # Harvested/deferred thumbnails write after `items` already triggered NOTIFY; emit a
    # second notification so open UIs render the new cover image without a manual reload.
    try:
        await db.execute("SELECT pg_notify('drive_changed', 'thumbnails')")
    except Exception:  # noqa: BLE001
        pass


_PERFORMANCE_MIGRATIONS: tuple[tuple[str, str], ...] = (
    ("parts.file_id", "ALTER TABLE parts ADD COLUMN IF NOT EXISTS file_id TEXT"),
    ("upload_jobs.is_private", "ALTER TABLE upload_jobs ADD COLUMN IF NOT EXISTS is_private INTEGER NOT NULL DEFAULT 0"),
    ("parts.thumb_missing", "ALTER TABLE parts ADD COLUMN IF NOT EXISTS thumb_missing INTEGER NOT NULL DEFAULT 0"),
    ("thumbnails.source", "ALTER TABLE thumbnails ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'telegram'"),
    ("idx_items_folder", "CREATE INDEX IF NOT EXISTS idx_items_folder ON items(folder_id)"),
    (
        "idx_items_active_scope",
        "CREATE INDEX IF NOT EXISTS idx_items_active_scope ON items(is_private, folder_id, updated_at DESC) WHERE deleted_at IS NULL",
    ),
    (
        "idx_items_trash_scope",
        "CREATE INDEX IF NOT EXISTS idx_items_trash_scope ON items(is_private, folder_id, deleted_at DESC) WHERE deleted_at IS NOT NULL",
    ),
    ("idx_item_tags_tag", "CREATE INDEX IF NOT EXISTS idx_item_tags_tag ON item_tags(tag_id, item_id)"),
    ("idx_parts_item_msg", "CREATE INDEX IF NOT EXISTS idx_parts_item_msg ON parts(item_id, channel_msg_id ASC)"),
    ("idx_thumbnails_part", "CREATE INDEX IF NOT EXISTS idx_thumbnails_part ON thumbnails(part_id)"),
    ("idx_subtitles_part", "CREATE INDEX IF NOT EXISTS idx_subtitles_part ON subtitles(part_id)"),
    (
        "idx_upload_jobs_pending_id",
        "CREATE INDEX IF NOT EXISTS idx_upload_jobs_pending_id ON upload_jobs(id) WHERE status = 'pending'",
    ),
    (
        "idx_download_jobs_queued_id",
        "CREATE INDEX IF NOT EXISTS idx_download_jobs_queued_id ON download_jobs(id) WHERE status IN ('queued','downloaded','uploading')",
    ),
    (
        "idx_download_jobs_active_source",
        "CREATE INDEX IF NOT EXISTS idx_download_jobs_active_source ON download_jobs(source) WHERE status = 'downloading'",
    ),
    (
        "idx_unpack_jobs_queued_id",
        "CREATE INDEX IF NOT EXISTS idx_unpack_jobs_queued_id ON unpack_jobs(id) WHERE status = 'queued'",
    ),
    (
        "idx_tg_import_jobs_queued_id",
        "CREATE INDEX IF NOT EXISTS idx_tg_import_jobs_queued_id ON tg_import_jobs(id) WHERE status IN ('queued','downloaded','uploading')",
    ),
    (
        "uq_upload_jobs_staged_path",
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_upload_jobs_staged_path ON upload_jobs(source_path) WHERE origin = 'upload'",
    ),
    (
        "uq_unpack_jobs_active_item",
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_unpack_jobs_active_item ON unpack_jobs(item_id) WHERE status IN ('queued','running')",
    ),
    (
        "idx_purged_messages_pending",
        "CREATE INDEX IF NOT EXISTS idx_purged_messages_pending ON purged_messages(channel_msg_id) WHERE tg_deleted = 0",
    ),
    (
        "idx_watch_history_watched_at",
        "CREATE INDEX IF NOT EXISTS idx_watch_history_watched_at ON watch_history(watched_at DESC)",
    ),
    ("uq_tags_name_ci", "CREATE UNIQUE INDEX IF NOT EXISTS uq_tags_name_ci ON tags(lower(name))"),
    (
        "uq_folders_parent_name_ci",
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_folders_parent_name_ci ON folders(parent_id, lower(name)) WHERE parent_id IS NOT NULL",
    ),
    (
        "uq_folders_root_name_ci",
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_folders_root_name_ci ON folders(lower(name)) WHERE parent_id IS NULL",
    ),
)


async def ensure_performance_indexes(db) -> None:
    """Idempotently ensure columns and indexes exist on pre-existing PostgreSQL volumes.

    Each DDL statement runs in its own try/except block so a unique-index collision on
    legacy rows logs a warning rather than silently aborting later non-unique indexes.
    """
    await ensure_purge_schema(db)
    try:
        await ensure_watch_history_schema(db)
    except Exception as exc:  # noqa: BLE001
        log.warning("Auto-migration skipped for watch_history: %s", exc)
    for label, sql in _PERFORMANCE_MIGRATIONS:
        try:
            await db.execute(sql)
        except Exception as exc:  # noqa: BLE001 — keep non-conflicting indexes applying
            log.warning("Auto-migration skipped for %s: %s", label, exc)
