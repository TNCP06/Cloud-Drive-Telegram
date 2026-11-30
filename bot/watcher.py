"""
Upload watcher — bridge between web → Telegram (Telethon). Runs on the laptop OR on
the server (EC2/VPS); the two are interchangeable.

The web inserts rows into `upload_jobs`. This script polls that table and, per job,
uploads to the channel with the caption contract "Title | i/total | tags". There are
two origins:

  - origin='local'  : file already on this machine (source_path = a path).
        archive  → 7-Zip split (folder/archive) → upload each part as a document.
        media → upload the file whole as media (Telegram makes the thumbnail).
        The source is never deleted.

  - origin='upload' : file was pushed via the web's resumable endpoint into a shared
        staging dir (source_path = that dir, cleanup_source=1). NO 7-Zip:
        archive  → if ≤ part_size, one part; else RAW STREAMING SPLIT — read one
                <2 GB window at a time, upload it, delete it (caps disk at ~1 part).
        media → upload the staged file whole as media.
        After success the whole staging dir is deleted. Reassembly on download is a
        plain concat (copy /b a+b > out  |  cat a b > out), not 7-Zip.

Media over Telegram's ~2 GB cap never gets raw-split (that would make parts 2..N
un-decodable): a video is cut by ffmpeg into keyframe-aligned segments that each play on
their own (see plan_media / split_video), so it stays streamable as one multi-part item.

Resume: parts_done is a per-part checkpoint. A retried job skips parts already pushed
to Telegram instead of starting over. The bot (channel_post handler) indexes results.

Start and keep running:
    python watcher.py

Requires: worker.session (Telethon login, see login.py), bot MUST be admin in the channel,
env vars TG_API_ID/HASH, STORAGE_CHANNEL_ID, DATABASE_URL, (optional) SEVENZIP_PATH (local
archives only), WORKER_OUT_DIR (temp split parts).
"""

import asyncio
import glob
import math
import re
import os
import shutil
import tempfile
import time

from dotenv import load_dotenv
from telethon import TelegramClient
from pg_db import create_client

from bot_config import PIKPAK_MAX_BYTES
from tg_helpers import VIDEO_EXTS as _VIDEO_EXTS, encode_thumbnail_async, slugify
import tg_botapi_upload as botapi
import tg_import
import unpack

load_dotenv()

API_ID = int(os.environ["TG_API_ID"])
API_HASH = os.environ["TG_API_HASH"]
STORAGE_CHANNEL_ID = int(os.environ["STORAGE_CHANNEL_ID"])
SESSION = os.environ.get("WORKER_SESSION", "worker")
SEVENZIP = os.environ.get("SEVENZIP_PATH", "7z")
OUT_DIR = os.environ.get("WORKER_OUT_DIR", os.path.join(tempfile.gettempdir(), "tcd_upload_parts"))
POLL_INTERVAL = 5
# Target size of one video segment (see split_video). Deliberately under PIKPAK_MAX_BYTES
# (Telegram's ~2 GB cap): the segment muxer can only cut on a keyframe, so a real segment
# always lands a little above the target. Tune it here if your keyframe interval is huge.
VIDEO_SEGMENT_MB = int(os.environ.get("VIDEO_SEGMENT_MB", 1800))


async def _run_proc(cmd: list[str], timeout: float | None = None) -> tuple[int, str, str]:
    """Run an external process asynchronously to avoid blocking the Telethon event loop."""
    proc = await asyncio.create_subprocess_exec(
        *cmd,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout_bytes, stderr_bytes = await (
            asyncio.wait_for(proc.communicate(), timeout=timeout)
            if timeout
            else proc.communicate()
        )
        return (
            proc.returncode or 0,
            stdout_bytes.decode("utf-8", errors="replace"),
            stderr_bytes.decode("utf-8", errors="replace"),
        )
    except asyncio.TimeoutError:
        try:
            proc.kill()
        except OSError:
            pass
        await proc.wait()
        raise TimeoutError(f"Command timed out after {timeout}s: {' '.join(cmd)}")


# ---------------------------------------------------------------------------
# Caption / naming helpers
# ---------------------------------------------------------------------------
def normalize_tags(raw: "str | None") -> str:
    """'rpg ,  fantasy' -> 'rpg, fantasy' (ready-to-use string for the caption)."""
    if not raw:
        return ""
    return ", ".join(t.strip() for t in raw.split(",") if t.strip())


def build_caption(title: str, idx: int, total: int, tags: str) -> str:
    """Caption contract: 'Title | part/total | tag1, tag2'."""
    return f"{title} | {idx}/{total} | {tags}"


def safe_name(title: str) -> str:
    """Safe archive name derived from the title."""
    name = re.sub(r"[^\w\-. ]", "", title).strip().replace(" ", "_")
    return name or "archive"


def collect_parts(path: str) -> list:
    """Collect sorted split parts from a path (file .001/.7z, or directory)."""
    if os.path.isdir(path):
        parts = glob.glob(os.path.join(path, "*.7z.*")) or glob.glob(os.path.join(path, "*.0*"))
    else:
        # path may be "name.7z.001" or "name.7z" -> grab all "name.7z.*"
        base = re.sub(r"\.\d{3}$", "", path)  # strip .001 suffix
        parts = glob.glob(base + ".*")
        if not parts and os.path.isfile(path):
            parts = [path]

    def key(p):
        m = re.search(r"\.(\d+)$", p)
        return int(m.group(1)) if m else 0

    return sorted((p for p in parts if os.path.isfile(p)), key=key)


# ---------------------------------------------------------------------------
# Thumbnail helpers
# ---------------------------------------------------------------------------
# Multi-volume archive part number, from the two common cloud-drive schemes:
#   name.EXT.001 / .002        (7-Zip / split-zip numeric — require the .EXT. so a bare
#                               "backup.2024" is NOT mistaken for part 2024)
#   name.partN.rar / .part01   (modern RAR)
# ponytail: old-RAR .rNN and classic split-zip .z01/.zip use inverted/offset ordering —
# rare from cloud drives and ambiguous, so left unhandled (they still get caught, not crash).
_VOL_RAR_RE = re.compile(r"\.part0*(\d+)\.rar$", re.IGNORECASE)
_VOL_NUM_RE = re.compile(r"\.[^.\s]+\.(\d{3,})$")


def _volume_no(path: str) -> "int | None":
    """Multi-volume part number from the filename, else None (single file)."""
    base = os.path.basename(path)
    m = _VOL_RAR_RE.search(base) or _VOL_NUM_RE.search(base)
    return int(m.group(1)) if m else None


async def make_video_thumbnail(path: str) -> "str | None":
    """Extract a frame at 1 s via ffmpeg. Returns temp JPEG path, or None if unavailable/failed."""
    if os.path.splitext(path)[1].lower() not in _VIDEO_EXTS:
        return None
    thumb_path = path + ".thumb.jpg"
    try:
        ret, _, _ = await _run_proc(
            ["ffmpeg", "-ss", "1", "-i", path,
             "-vframes", "1", "-vf", "scale=320:-2", "-q:v", "5", "-y", thumb_path],
            timeout=30,
        )
        if ret == 0 and os.path.exists(thumb_path) and os.path.getsize(thumb_path) > 0:
            return thumb_path
    except (FileNotFoundError, TimeoutError, OSError):
        pass
    return None


async def _store_thumbnails(db, thumb_b64: str, thumb_mime: str, channel_msg_ids: list):
    """Background: store the ffmpeg thumbnail once the bot has indexed each part.

    Retries every 10 s for up to 70 s. Uses INSERT OR IGNORE so the bot's own
    harvest (if it succeeds from Telegram's async generation) takes priority.
    """
    for channel_msg_id in channel_msg_ids:
        for attempt in range(7):
            await asyncio.sleep(5 if attempt == 0 else 10)
            try:
                result = await db.execute(
                    "INSERT INTO thumbnails (part_id, mime, data, source) "
                    "SELECT id, ?, ?, 'ffmpeg' FROM parts WHERE channel_msg_id = ? "
                    "ON CONFLICT (part_id) DO UPDATE SET mime=excluded.mime, data=excluded.data, "
                    "source=excluded.source WHERE thumbnails.source = 'telegram'",
                    [thumb_mime, thumb_b64, channel_msg_id],
                )
                if getattr(result, "rows_affected", 0):
                    print(f"  [thumb] Stored ffmpeg thumbnail for channel_msg_id={channel_msg_id}")
                    break
            except Exception as e:  # noqa: BLE001
                print(f"  [thumb] Retry {attempt + 1} failed for channel_msg_id={channel_msg_id}: {e}")


# ---------------------------------------------------------------------------
# DB helpers
# ---------------------------------------------------------------------------
async def claim_next(db):
    rs = await db.execute(
        "UPDATE upload_jobs SET status='running', message='starting...', "
        "updated_at=now_text() "
        "WHERE id = (SELECT id FROM upload_jobs WHERE status='pending' ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED) "
        "RETURNING id, kind, title, tags, source_path, part_size, origin, cleanup_source, parts_done, is_private"
    )
    if not rs.rows:
        return None
    r = rs.rows[0]
    job = {
        "id": r[0], "kind": r[1], "title": r[2],
        "tags": r[3], "path": r[4], "part_size": r[5],
        "origin": r[6] or "local", "cleanup_source": r[7] or 0, "parts_done": r[8] or 0,
        "is_private": r[9] or 0,
    }
    return job


async def set_parts_done(db, jid, n):
    await db.execute(
        "UPDATE upload_jobs SET parts_done=?, updated_at=now_text() WHERE id=?", [n, jid]
    )


async def set_progress(db, jid, pct):
    await db.execute(
        "UPDATE upload_jobs SET progress=?, updated_at=now_text() WHERE id=?", [pct, jid]
    )


async def set_status(db, jid, status, message, pct=None, channel_msg_ids=None):
    if channel_msg_ids is not None:
        await db.execute(
            "UPDATE upload_jobs SET status=?, message=?, progress=COALESCE(?, progress), channel_msg_ids=?, updated_at=now_text() WHERE id=?",
            [status, message, pct, channel_msg_ids, jid],
        )
    elif pct is None:
        await db.execute(
            "UPDATE upload_jobs SET status=?, message=?, updated_at=now_text() WHERE id=?",
            [status, message, jid],
        )
    else:
        await db.execute(
            "UPDATE upload_jobs SET status=?, message=?, progress=?, updated_at=now_text() WHERE id=?",
            [status, message, pct, jid],
        )


# ---------------------------------------------------------------------------
# ---------------------------------------------------------------------------
async def split_archive(path, title, part_mb):
    os.makedirs(OUT_DIR, exist_ok=True)
    archive = os.path.join(OUT_DIR, f"{safe_name(title)}.7z")
    cmd = [SEVENZIP, "a", f"-v{part_mb}m", "-mx=0", "-y", archive, path]
    print("→ Split:", " ".join(cmd))
    try:
        ret, _, stderr = await _run_proc(cmd)
        if ret != 0:
            raise RuntimeError(f"7-Zip failed (exit {ret}): {stderr.strip()[-200:]}")
    except FileNotFoundError:
        raise RuntimeError(f"7-Zip not found: '{SEVENZIP}'. Set SEVENZIP_PATH in .env.")
    parts = collect_parts(archive)
    if not parts:
        raise RuntimeError("Split finished but no parts found.")
    return parts


# ---------------------------------------------------------------------------
# Video split — playable segments, not raw byte slices
# ---------------------------------------------------------------------------
async def video_duration(path: str) -> float:
    """Container duration in seconds via ffprobe (0.0 if unreadable)."""
    try:
        ret, stdout, _ = await _run_proc(
            ["ffprobe", "-v", "quiet", "-show_entries", "format=duration",
             "-of", "default=nw=1:nk=1", path],
            timeout=60,
        )
        if ret == 0 and stdout.strip():
            return float(stdout.strip())
        return 0.0
    except (FileNotFoundError, TimeoutError, ValueError, OSError):
        return 0.0


async def split_video(path: str) -> list:
    """Cut a video too big for Telegram into segments that EACH PLAY ON THEIR OWN.

    A raw byte split (split_archive / write_window) makes parts 2..N un-decodable, so a big
    video could only be stored, never streamed. ffmpeg's segment muxer cuts on keyframes and
    writes a full container per piece instead — the parts upload as normal media, so the whole
    video stays watchable in the drive (Shift+←/→ moves between parts in the viewer).

    Stream copy only: no re-encode, so this runs at disk speed and loses no quality.

    ponytail: the muxer can only cut at the first keyframe AFTER each boundary, so segments
    land somewhat above the target — VIDEO_SEGMENT_MB (1800) is the headroom under the 2 GB
    cap. A source with a pathological keyframe interval can still overshoot, so an oversized
    result is re-cut with more segments (bounded) rather than failing the upload.
    """
    size = os.path.getsize(path)
    duration = await video_duration(path)
    if duration <= 0:
        raise RuntimeError("ffprobe could not read the video duration.")

    os.makedirs(OUT_DIR, exist_ok=True)
    # Segments are written whole before the first one is sent, so the split needs room for a
    # second copy of the file. Check up front instead of dying mid-way with a cryptic ffmpeg error.
    try:
        free = shutil.disk_usage(OUT_DIR).free
    except OSError:
        free = None
    if free is not None and free < size * 1.05:
        raise RuntimeError(
            f"Not enough disk to split this video: {size // 1048576} MB needed in "
            f"{OUT_DIR}, {free // 1048576} MB free.")

    stem, ext = os.path.splitext(os.path.basename(path))
    pattern = os.path.join(OUT_DIR, f"{safe_name(stem)}.seg%03d{ext}")
    found = os.path.join(OUT_DIR, f"{safe_name(stem)}.seg[0-9][0-9][0-9]{ext}")
    n = max(2, math.ceil(size / (VIDEO_SEGMENT_MB * 1024 * 1024)))

    for attempt in range(3):
        for stale in glob.glob(found):
            try:
                os.remove(stale)
            except OSError:
                pass
        cmd = ["ffmpeg", "-y", "-i", path, "-map", "0", "-c", "copy", "-ignore_unknown",
               "-f", "segment", "-segment_time", f"{duration / n:.3f}",
               "-reset_timestamps", "1", pattern]
        print(f"→ Video split ({n} segments):", " ".join(cmd))
        ret, _, stderr = await _run_proc(cmd)
        if ret != 0:
            raise RuntimeError(f"ffmpeg segment failed: {stderr.strip()[-300:]}")
        parts = sorted(glob.glob(found))
        if not parts:
            raise RuntimeError("ffmpeg produced no segments.")
        biggest = max(os.path.getsize(p) for p in parts)
        if biggest <= PIKPAK_MAX_BYTES:
            return parts
        print(f"  [split] segment of {biggest // 1048576} MB is over the cap — re-cutting")
        n += max(1, n // 2)
    raise RuntimeError("Could not cut this video into parts under the 2 GB cap.")


async def plan_media(staged: str) -> tuple:
    """Upload plan for a media file: whole if it fits, playable segments if it's a big video,
    raw streaming split otherwise (huge non-video media — stored, not streamable)."""
    if os.path.getsize(staged) <= PIKPAK_MAX_BYTES:
        return ("list", [staged], False)
    if os.path.splitext(staged)[1].lower() in _VIDEO_EXTS:
        return ("list", await split_video(staged), False)
    return ("stream", staged, True)


# ---------------------------------------------------------------------------
# Staged (browser) uploads — no 7-Zip, raw streaming split
# ---------------------------------------------------------------------------
def resolve_staged_file(source_path: str) -> str:
    """source_path is the staging dir for a browser upload — return the single file in it."""
    if os.path.isfile(source_path):
        return source_path  # tolerate a direct file path
    if not os.path.isdir(source_path):
        raise RuntimeError(f"Staged upload not found: {source_path}")
    files = [
        os.path.join(source_path, n)
        for n in sorted(os.listdir(source_path))
        if os.path.isfile(os.path.join(source_path, n))
    ]
    if not files:
        raise RuntimeError(f"No staged file in: {source_path}")
    # Normally exactly one; pick the largest defensively.
    return max(files, key=os.path.getsize)


def write_window(src: str, offset: int, length: int, dst: str) -> None:
    """Copy a byte window [offset, offset+length) of src into dst (8 MB buffer)."""
    buf = 8 * 1024 * 1024
    with open(src, "rb") as f, open(dst, "wb") as o:
        f.seek(offset)
        remaining = length
        while remaining > 0:
            chunk = f.read(min(buf, remaining))
            if not chunk:
                break
            o.write(chunk)
            remaining -= len(chunk)


# ---------------------------------------------------------------------------
# Part send — fast path via local Bot API, Telethon fallback
# ---------------------------------------------------------------------------
# EMA of the measured bot-api upload throughput — seeds the estimated progress ticker below.
_botapi_bps = {"v": 30 * 1024 * 1024}


async def _harvest_thumbnail(client, channel, db, part_id: int, msg_id: int) -> None:
    """Store the thumbnail for a part we uploaded AND indexed ourselves.

    The bot's indexer normally does this (indexing.py), but it never sees a channel_post
    for the bot token's own posts, so the fast path has to do it. Telethon reads the
    thumbnail straight off the message — no Bot API getFile plumbing needed. Best-effort:
    the bot's hourly sweep re-tries anything missed here.
    """
    try:
        from db_ops import upsert_thumbnail
        from tg_helpers import encode_thumbnail

        msg = await client.get_messages(channel, ids=msg_id)
        if not msg or not msg.media:
            return
        data = await client.download_media(msg, thumb=-1, file=bytes)
        if not data:
            return
        mime, data_b64 = encode_thumbnail(data)
        await upsert_thumbnail(db, part_id, mime, data_b64)
    except Exception as e:  # noqa: BLE001
        print(f"  [botapi] thumbnail harvest failed for msg {msg_id} ({e}); the bot sweep will retry")


async def _send_part(client, channel, db, path, caption, as_document, thumb, cb,
                     *, title, tags, part_no, total, kind, is_private=False) -> int:
    """Send one part and return its channel message id.

    Fast path: the local telegram-bot-api server (bot account → no FLOOD_PREMIUM_WAIT,
    reads the file straight off the shared staging volume). The bot never sees its own
    posts as channel_post updates, so the part is indexed inline here. Any failure — or
    a file the API server can't see (laptop paths) — falls back to the original Telethon
    send, which the bot indexes via channel_post as before.

    The server does the actual upload, so there is no per-byte callback — instead a
    ticker advances `cb` with ESTIMATED bytes (measured-throughput EMA, capped at 97%)
    so the web progress bar keeps moving instead of jumping 0 → done.
    """
    if botapi.available(path):
        size = os.path.getsize(path)
        start = time.monotonic()

        async def _tick():
            while True:
                await asyncio.sleep(1)
                cb(min(size * 0.97, (time.monotonic() - start) * _botapi_bps["v"]), size)

        ticker = asyncio.create_task(_tick())
        try:
            msg_id, file_id, _ = await botapi.send_part(
                path, caption, as_document, STORAGE_CHANNEL_ID, thumb=thumb)
            elapsed = max(time.monotonic() - start, 0.001)
            _botapi_bps["v"] = 0.5 * _botapi_bps["v"] + 0.5 * (size / elapsed)
            _, part_id = await botapi.index_uploaded(
                db, title, tags, part_no, total, kind, msg_id,
                os.path.basename(path), size, file_id, is_private=is_private)
            if kind == "media":
                await _harvest_thumbnail(client, channel, db, part_id, msg_id)
            cb(size, size)
            return msg_id
        except Exception as e:  # noqa: BLE001
            print(f"  [botapi] fast path failed ({e}); falling back to Telethon")
        finally:
            ticker.cancel()
    msg = await _send_file_smart(client, channel, path, caption, as_document, thumb, cb)
    # Inline indexing carries job-only privacy metadata that a Telegram caption cannot encode.
    await botapi.index_uploaded(
        db, title, tags, part_no, total, kind, msg.id,
        os.path.basename(path), os.path.getsize(path), None, is_private=is_private,
    )
    return msg.id


# ---------------------------------------------------------------------------
# Media send with graceful photo fallback
# ---------------------------------------------------------------------------
async def _send_file_smart(client, channel, path, caption, as_document, thumb, cb):
    """Send one part. If a PHOTO send fails because Telegram can't process the image
    (e.g. AVIF/HEIC saved as .jpg → "Failure while processing image"), convert it to JPEG
    with ffmpeg and retry as a photo so it keeps a thumbnail/preview; if that still fails,
    fall back to a document so the upload never dies. Documents/videos are sent unchanged."""
    try:
        return await client.send_file(
            channel, path, caption=caption,
            force_document=as_document, supports_streaming=not as_document,
            thumb=thumb, progress_callback=cb,
        )
    except Exception as e:  # noqa: BLE001
        if as_document:
            raise  # documents don't go through Telegram's image pipeline
        low = str(e).lower()
        if not any(k in low for k in ("image", "photo", "media")):
            raise  # unrelated failure (network, flood, …) — let the caller handle it
        print(f"  [smart] photo send failed ({e}); converting to JPEG and retrying…")
        jpg = f"{path}.conv.jpg"
        try:
            ret, _, _ = await _run_proc(["ffmpeg", "-y", "-i", path, "-frames:v", "1", jpg], timeout=60)
            if ret == 0 and os.path.exists(jpg) and os.path.getsize(jpg) > 0:
                return await client.send_file(
                    channel, jpg, caption=caption,
                    force_document=False, supports_streaming=False,
                    thumb=thumb, progress_callback=cb,
                )
        except Exception as e2:  # noqa: BLE001
            print(f"  [smart] JPEG retry failed ({e2}); sending as document.")
        finally:
            if os.path.exists(jpg):
                try:
                    os.remove(jpg)
                except OSError:
                    pass
        # Last resort: document (never lose the file).
        return await client.send_file(
            channel, path, caption=caption, force_document=True,
            thumb=thumb, progress_callback=cb,
        )


# ---------------------------------------------------------------------------
# Process a single job
# ---------------------------------------------------------------------------
async def process(client, db, channel, job):
    jid, kind, title = job["id"], job["kind"], job["title"].strip()
    tags = normalize_tags(job["tags"])
    path = job["path"]
    origin = job.get("origin", "local")
    cleanup_source = bool(job.get("cleanup_source", 0))
    parts_done = int(job.get("parts_done", 0) or 0)
    is_private = bool(job.get("is_private", 0))
    part_mb = int(job["part_size"] or 1500)
    print(f"\n=== Job #{jid}: [{kind}/{origin}] {title} ←  {path}"
          + (f"  (resume from part {parts_done + 1})" if parts_done else ""))

    state = {"pct": 0, "running": True}

    async def updater():
        last = -1
        while state["running"]:
            if state["pct"] != last:
                last = state["pct"]
                await set_progress(db, jid, last)
            await asyncio.sleep(2)

    upd_task = asyncio.create_task(updater())

    # What to clean up at the very end (only on success).
    temp_parts: list[str] = []   # files WE created (local 7-Zip split)
    stream_src: "str | None" = None   # staged file we stream-split (don't pre-split)
    source_dir_to_delete: "str | None" = None  # whole staging dir for browser uploads
    video_segments = False       # parts are playable video segments → one item each
    succeeded = False  # staging is only freed on success — an errored job keeps
    # its staged file so retryUpload can resume from parts_done instead of failing
    # with "Staged upload not found". Orphans (cancel/crash/abandon) are reclaimed
    # by sweep_orphan_staging().

    try:
        part_bytes = part_mb * 1024 * 1024

        # ---- Build the upload plan ----------------------------------------
        # plan = ("list", [paths...], as_document)  → upload each path
        #      = ("stream", staged_file, as_document) → raw-split on the fly
        if origin == "upload":
            staged = resolve_staged_file(path)
            
            # Convert webp to jpg automatically if uploaded
            if staged.lower().endswith(".webp"):
                try:
                    from PIL import Image
                    with Image.open(staged) as img:
                        if img.mode not in ("RGB", "L"):
                            img = img.convert("RGB")
                        new_path = staged[:-5] + ".jpg"
                        img.save(new_path, format="JPEG", quality=90)
                    os.remove(staged)
                    staged = new_path
                    if title.lower().endswith(".webp"):
                        title = title[:-5] + ".jpg"
                        await db.execute("UPDATE upload_jobs SET title = ? WHERE id = ?", [title, jid])
                except Exception as e:
                    print(f"  [warn] Failed to convert webp to jpg: {e}")

            if cleanup_source:
                source_dir_to_delete = path if os.path.isdir(path) else None
            if kind == "media":
                plan = await plan_media(staged)
                if plan[0] == "list" and plan[1] != [staged]:
                    temp_parts = plan[1]      # ffmpeg segments — ours to delete
                    video_segments = True
                elif plan[0] == "stream":
                    stream_src = staged
            else:
                size = os.path.getsize(staged)
                if size <= part_bytes:
                    plan = ("list", [staged], True)
                else:
                    stream_src = staged
                    plan = ("stream", staged, True)
        else:  # local
            if kind == "archive":
                if not os.path.exists(path):
                    raise RuntimeError(f"Path not found: {path}")
                temp_parts = await split_archive(path, title, part_mb)
                plan = ("list", temp_parts, True)
            else:
                if not os.path.isfile(path):
                    raise RuntimeError(f"Media file not found: {path}")
                plan = await plan_media(path)
                if plan[0] == "list" and plan[1] != [path]:
                    temp_parts = plan[1]
                    video_segments = True
                elif plan[0] == "stream":
                    stream_src = path

        as_document = plan[2]
        first_file = plan[1] if plan[0] == "stream" else plan[1][0]
        
        # Telegram treats .webp/.tgs as stickers when force_document=False, which breaks captions.
        if first_file.lower().endswith((".webp", ".tgs", ".webm")):
            as_document = True

        # ---- total parts --------------------------------------------------
        if plan[0] == "stream":
            total = max(1, math.ceil(os.path.getsize(stream_src) / part_bytes))
        else:
            total = len(plan[1])

        if parts_done:
            state["pct"] = min(99, int(parts_done / total * 100))
        await set_status(db, jid, "running", f"uploading {total} part(s)…", state["pct"])

        # Crash-resume reconcile: a part sent to Telegram but not yet checkpointed
        # (crash between _send_part and set_parts_done) would be re-sent AND
        # re-indexed on retry. upsert_part is keyed on channel_msg_id, so the
        # duplicate lands as a SECOND part row and corrupts the item totals.
        # Archive items group deterministically by slug, so part numbers already
        # indexed are skipped below. (Video segments become one item EACH with a
        # per-message slug, so they cannot be reconciled — residual risk noted.)
        indexed_parts: set[int] = set()
        if parts_done and kind == "archive" and not video_segments:
            try:
                rs = await db.execute(
                    "SELECT p.part_number FROM parts p "
                    "JOIN items i ON i.id = p.item_id WHERE i.slug = ?",
                    [slugify(title)],
                )
                indexed_parts = {int(r[0]) for r in rs.rows}
            except Exception:  # noqa: BLE001 — best-effort; the checkpoint still guards
                indexed_parts = set()

        # ---- thumbnail (media only) --------------------------------------
        # Video segments become one item EACH (index_uploaded gives every media message its own
        # slug), so each one gets a cover cut from its OWN first frame — a shared cover would
        # show part 1's frame on every part in the grid.
        thumb_path = None if video_segments else (
            (await make_video_thumbnail(first_file)) if kind == "media" else None)
        thumb_b64 = None
        thumb_mime = "image/webp"
        if thumb_path:
            try:
                with open(thumb_path, "rb") as f:
                    thumb_mime, thumb_b64 = await encode_thumbnail_async(f.read())
                print(f"  Thumbnail generated: {os.path.basename(thumb_path)}")
            except OSError:
                thumb_path = None

        def make_cb(i):
            def cb(sent, tot):
                frac = (sent / tot) if tot else 0
                state["pct"] = min(99, int(((i - 1) + frac) / total * 100))
            return cb

        uploaded_msg_ids: list = []
        try:
            if plan[0] == "stream":
                base = os.path.basename(stream_src)
                size = os.path.getsize(stream_src)
                for i in range(parts_done + 1, total + 1):
                    if i in indexed_parts:
                        # Sent + indexed by the crashed run, checkpoint missed it.
                        state["pct"] = min(99, int(i / total * 100))
                        await set_parts_done(db, jid, i)
                        continue
                    offset = (i - 1) * part_bytes
                    length = min(part_bytes, size - offset)
                    part_path = os.path.join(OUT_DIR, f"{base}.{i:03d}")
                    os.makedirs(OUT_DIR, exist_ok=True)
                    write_window(stream_src, offset, length, part_path)
                    caption = build_caption(title, i, total, tags)
                    print(f"  [{i}/{total}] {os.path.basename(part_path)} ({length} B)")
                    msg_id = await _send_part(
                         client, channel, db, part_path, caption, True, None, make_cb(i),
                         title=title, tags=tags, part_no=i, total=total, kind=kind,
                         is_private=is_private,
                    )
                    uploaded_msg_ids.append(msg_id)
                    state["pct"] = min(99, int(i / total * 100))
                    try:
                        os.remove(part_path)   # free disk immediately
                    except OSError:
                        pass
                    await set_parts_done(db, jid, i)
            else:
                for i, p in enumerate(plan[1], start=1):
                    if i <= parts_done:
                        continue  # already pushed in a previous run
                    # External multi-volume archives (.001/.002) arrive as separate
                    # jobs; number the part from the volume suffix, not the loop index,
                    # so sibling volumes do not collide on (item_id, part_number).
                    # ponytail: caption total may read "2/2" vs "1/1" across jobs;
                    # recompute_totals derives the current count after indexing.
                    if video_segments:
                        # Each segment is a standalone video AND a standalone item, so it carries
                        # its own title + a 1/1 part count. No '/' in the suffix — upsert_item
                        # splits titles on '/' into folders.
                        part_title, part_no, part_total = f"{title} — Part {i}", 1, 1
                        own_thumb = await make_video_thumbnail(p)
                    else:
                        part_no = _volume_no(p) or i
                        part_title, part_total = title, max(total, part_no)
                        own_thumb = thumb_path
                        if part_no in indexed_parts:
                            # Sent + indexed by the crashed run, checkpoint missed
                            # it — skip instead of creating a duplicate part row.
                            state["pct"] = min(99, int(i / total * 100))
                            await set_parts_done(db, jid, i)
                            continue
                    caption = build_caption(part_title, part_no, part_total, tags)
                    print(f"  [{part_no}/{part_total}] {os.path.basename(p)}")
                    msg_id = await _send_part(
                         client, channel, db, p, caption, as_document, own_thumb, make_cb(i),
                         title=part_title, tags=tags, part_no=part_no,
                         total=part_total, kind=kind, is_private=is_private,
                    )
                    uploaded_msg_ids.append(msg_id)
                    if video_segments:
                        if own_thumb:
                            try:
                                with open(own_thumb, "rb") as f:
                                    mime, b64 = await encode_thumbnail_async(f.read())
                                asyncio.create_task(_store_thumbnails(db, b64, mime, [msg_id]))
                            except OSError:
                                pass
                            finally:
                                try:
                                    os.remove(own_thumb)
                                except OSError:
                                    pass
                    state["pct"] = min(99, int(i / total * 100))
                    if p in temp_parts:
                        try:
                            os.remove(p)   # split part we created — free disk immediately
                        except OSError:
                            pass
                    await set_parts_done(db, jid, i)
        finally:
            if thumb_path:
                try:
                    os.remove(thumb_path)
                except OSError:
                    pass

        # Store ffmpeg thumbnail directly in Turso as a background task (non-blocking).
        # This is the fallback for when Telegram's async generation doesn't produce one.
        if thumb_b64 and uploaded_msg_ids:
            asyncio.create_task(_store_thumbnails(db, thumb_b64, thumb_mime, uploaded_msg_ids))

        state["pct"] = 100
        state["running"] = False
        await upd_task

        # ---- cleanup (success only) --------------------------------------
        removed = 0
        for p in temp_parts:  # local 7-Zip split files we created
            try:
                os.remove(p)
                removed += 1
            except OSError:
                pass
        if source_dir_to_delete:  # whole staging dir for a browser upload
            shutil.rmtree(source_dir_to_delete, ignore_errors=True)
            removed += 1

        msg = f"{total} part(s) uploaded" + (f" — cleaned up {removed} file(s)" if removed else "")
        await set_status(
            db, jid, "done", msg, 100,
            channel_msg_ids=",".join(str(m) for m in uploaded_msg_ids) if uploaded_msg_ids else None,
        )
        succeeded = True
        print(f"  ✓ Job #{jid} done. {msg}")
    except Exception as e:  # noqa: BLE001
        state["running"] = False
        try:
            await upd_task
        except Exception:
            pass
        await set_status(db, jid, "error", str(e)[:300])
        print(f"  ✗ Job #{jid} failed: {e}")
    finally:
        if temp_parts:
            for p in temp_parts:
                try:
                    if os.path.exists(p):
                        os.remove(p)
                except OSError:
                    pass
        # Staging survives errors (resume needs it); cancel/crash/abandon leftovers
        # are reclaimed by sweep_orphan_staging(), and web cancelUpload deletes live
        # staging for jobs that never ran.
        if succeeded and source_dir_to_delete:
            try:
                if os.path.exists(source_dir_to_delete):
                    shutil.rmtree(source_dir_to_delete, ignore_errors=True)
            except OSError:
                pass


# ---------------------------------------------------------------------------
# Orphan staging sweep — backup runs stage dozens of files, and any of these
# leave bytes behind on the shared volume: a browser tab closed before
# /complete (token dir, no job row), a crash mid-rmtree (done/canceled job but
# the dir survived), or a killed window copy in OUT_DIR. Error jobs keep their
# staging for a week of retries, then are reclaimed with a note on the job row.
# ---------------------------------------------------------------------------
_ORPHAN_MAX_AGE_S = int(float(os.environ.get("STAGING_ORPHAN_MAX_AGE_H", 24))) * 3600  # only delete
# job-less dirs older than this, so an in-flight chunked upload (job row not yet
# created) can never be swept.
_ERROR_RETENTION_S = int(float(os.environ.get("STAGING_ERROR_RETENTION_DAYS", 7))) * 24 * 3600  # error jobs
# keep staging this long for retries; older than that the user has abandoned them,
# so the disk is reclaimed (the job row stays 'error' with a note — re-select the
# file to retry from scratch).


def _staging_root() -> "str | None":
    """Shared staging root, or None when it cannot be determined safely.

    In compose UPLOAD_STAGING_DIR=/staging and OUT_DIR=/staging/_parts; locally
    OUT_DIR falls back to the OS temp dir, whose parent must NOT be swept.
    """
    explicit = os.environ.get("UPLOAD_STAGING_DIR")
    if explicit and os.path.isdir(explicit):
        return explicit
    if os.path.basename(os.path.normpath(OUT_DIR)) == "_parts":
        parent = os.path.dirname(os.path.normpath(OUT_DIR))
        if os.path.isdir(parent):
            return parent
    return None


def _dir_size(path: str) -> int:
    total = 0
    for root, _, files in os.walk(path):
        for f in files:
            try:
                total += os.path.getsize(os.path.join(root, f))
            except OSError:
                pass
    return total


async def sweep_orphan_staging(db) -> int:
    """Delete staging that no live job can still need. Returns bytes freed."""
    root = _staging_root()
    if not root:
        print("  [sweep] staging root unknown — skipping orphan sweep")
        return 0
    try:
        rs = await db.execute(
            "SELECT source_path, status FROM upload_jobs WHERE origin = 'upload'"
        )
    except Exception as e:  # noqa: BLE001 — never let the sweep kill startup
        print(f"  [sweep] job lookup failed ({e}) — skipping")
        return 0
    live: set[str] = set()      # queued/pending/running → keep, any age
    terminal: set[str] = set()  # done/canceled → rmtree leftover, any age
    error_dirs: set[str] = set()  # error → keep 7 days for retries, then reclaim
    for r in rs.rows:
        p = os.path.normpath(str(r[0] or ""))
        if not p:
            continue
        if str(r[1]) in ("queued", "pending", "running"):
            live.add(p)
        elif str(r[1]) == "error":
            error_dirs.add(p)
        else:
            terminal.add(p)
    try:
        names = os.listdir(root)
    except OSError:
        return 0
    now = time.time()
    freed = 0
    protected = live | error_dirs
    for n in names:
        # Owned by other pipelines with their own reclaim: downloader staging,
        # unpack workdirs, and our own window-copy output (swept by age below).
        if n in ("_pikpak", "_unpack", "_parts"):
            continue
        p = os.path.join(root, n)
        if not os.path.isdir(p) or os.path.islink(p):
            continue
        norm = os.path.normpath(p)
        if norm in live:
            continue
        if norm in error_dirs:
            # Abandoned-failure retention: a week of retry grace, then reclaim.
            try:
                age = now - os.path.getmtime(p)
            except OSError:
                continue
            if age > _ERROR_RETENTION_S:
                freed += _dir_size(p)
                shutil.rmtree(p, ignore_errors=True)
                try:
                    await db.execute(
                        "UPDATE upload_jobs SET message='Staged retry copy discarded after 7 days "
                        "— re-select the file to retry from scratch.', updated_at=now_text() "
                        "WHERE source_path = ? AND status = 'error'",
                        [norm],
                    )
                except Exception:  # noqa: BLE001 — the disk is already reclaimed; note is bonus
                    pass
            continue
        if norm in terminal:
            freed += _dir_size(p)
            shutil.rmtree(p, ignore_errors=True)
            continue
        # No job row at all (never completed, abandoned): age-gated, and never
        # when a live/error job still nests inside (future-proofing deeper layouts).
        if any(q == norm or q.startswith(norm + os.sep) for q in protected):
            continue
        try:
            age = now - os.path.getmtime(p)
        except OSError:
            continue
        if age > _ORPHAN_MAX_AGE_S:
            freed += _dir_size(p)
            shutil.rmtree(p, ignore_errors=True)
    # Stale window/segment copies in OUT_DIR (a killed job's <name>.001, …).
    # Anything still in flight is fresh; the age gate keeps this safe.
    try:
        for n in os.listdir(OUT_DIR):
            p = os.path.join(OUT_DIR, n)
            if not os.path.isfile(p):
                continue
            try:
                if now - os.path.getmtime(p) > _ORPHAN_MAX_AGE_S:
                    try:
                        freed += os.path.getsize(p)
                    except OSError:
                        pass
                    os.remove(p)
            except OSError:
                pass
    except OSError:
        pass
    if freed:
        print(f"  [sweep] reclaimed {freed // 1048576} MB of orphan staging")
    return freed


# ---------------------------------------------------------------------------
# Main loop
# ---------------------------------------------------------------------------
async def resolve_channel(client):
    try:
        return await client.get_entity(STORAGE_CHANNEL_ID)
    except Exception:
        async for d in client.iter_dialogs():
            if d.id == STORAGE_CHANNEL_ID:
                return d.entity
    raise RuntimeError(f"Channel {STORAGE_CHANNEL_ID} is not accessible by this account.")


async def purge_worker(client, channel, db, interval: int = 30):
    """Delete channel messages that were purged in the UI but that the BOT could not delete.

    Telegram refuses `deleteMessage` from a bot for a post made by the user account
    ("Bad Request: message can't be deleted"), so purge used to drop the DB rows and leave
    the file in the channel — where index_history re-indexed it on the next restart. The web
    and the bot now tombstone every purged message in `purged_messages`; this loop finishes
    the deletion with the account that posted it.
    """
    from db_ops import ensure_purge_schema
    await ensure_purge_schema(db)

    while True:
        try:
            rs = await db.execute(
                "SELECT channel_msg_id FROM purged_messages WHERE tg_deleted = 0 "
                "ORDER BY channel_msg_id LIMIT 100"
            )
            ids = [int(r[0]) for r in rs.rows]
            if ids:
                try:
                    await client.delete_messages(channel, ids)
                    done, failed = ids, []
                except Exception:  # noqa: BLE001 — one bad id fails the whole batch; retry singly
                    done, failed = [], []
                    for msg_id in ids:
                        try:
                            await client.delete_messages(channel, [msg_id])
                            done.append(msg_id)
                        except Exception as e:  # noqa: BLE001
                            print(f"  [purge] cannot delete msg {msg_id}: {e}")
                            failed.append(msg_id)
                for msg_id in done:
                    await db.execute(
                        "UPDATE purged_messages SET tg_deleted = 1 WHERE channel_msg_id = ? AND tg_deleted = 0",
                        [msg_id],
                    )
                for msg_id in failed:
                    # 2 = gave up (still a tombstone, so it can never be re-indexed) — this
                    # stops the loop from retrying the same undeletable message forever.
                    await db.execute(
                        "UPDATE purged_messages SET tg_deleted = 2 WHERE channel_msg_id = ? AND tg_deleted = 0",
                        [msg_id],
                    )
                if done:
                    print(f"  [purge] deleted {len(done)} message(s) from the channel")
        except Exception as e:  # noqa: BLE001 — keep the watcher alive; retry next tick
            print(f"  [purge] delete pass failed ({e}); retrying in {interval}s")
        await asyncio.sleep(interval)


async def main():
    db = create_client()
    try:
        async with TelegramClient(SESSION, API_ID, API_HASH) as client:
            channel = await resolve_channel(client)
            print(f"Watcher ready. Channel: {getattr(channel, 'title', channel)}")
            print(f"Split output: {OUT_DIR}")
            # Archive-unpack worker shares this process's Telethon client + p7zip.
            await unpack.ensure_schema(db)
            asyncio.create_task(unpack.worker_loop(client, channel, db))
            # Telegram-link-import worker shares this process's Telethon client (worker.session).
            await tg_import.ensure_schema(db)
            asyncio.create_task(tg_import.worker_loop(client, db))
            # Finishes purges the bot is not allowed to make (see purge_worker).
            asyncio.create_task(purge_worker(client, channel, db))
            # Backfill any missing schema columns / performance indexes individually so one
            # legacy uniqueness conflict never skips critical listing/join indexes.
            from db_ops import ensure_performance_indexes
            await ensure_performance_indexes(db)
            # Resume jobs left 'running' by a previous crash/kill: claim_next only
            # picks 'pending', and parts_done lets process() continue where it stopped.
            await db.execute(
                "UPDATE upload_jobs SET status='pending', message='resumed after restart', "
                "updated_at=now_text() WHERE status='running'"
            )
            # Reclaim staging orphaned by crashes/abandoned browser tabs so a big
            # backup run never slowly fills the shared volume with dead bytes.
            await sweep_orphan_staging(db)
            print("Polling upload_jobs… (Ctrl+C to stop)")
            while True:
                job = await claim_next(db)
                if job:
                    await process(client, db, channel, job)
                else:
                    await asyncio.sleep(POLL_INTERVAL)
    finally:
        await db.close()


if __name__ == "__main__":
    # Write PID → the "Stop watcher" button in the web UI can kill this process.
    pid_file = os.path.join(os.path.dirname(os.path.abspath(__file__)), "watcher.pid")
    try:
        with open(pid_file, "w") as f:
            f.write(str(os.getpid()))
    except OSError:
        pass
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\nWatcher stopped.")
    finally:
        try:
            os.remove(pid_file)
        except OSError:
            pass
