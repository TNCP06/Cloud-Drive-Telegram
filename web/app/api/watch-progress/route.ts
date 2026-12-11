import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { isAppAuthenticated } from "@/lib/apiAuth";
import { authorizeItem, canReadSpace } from "@/lib/resourceAuth";
import { db } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MIN_WATCH_THRESHOLD_SEC = 5;

export async function POST(req: NextRequest) {
  if (!(await isAppAuthenticated())) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const itemId = Number(body.itemId);
  if (!Number.isInteger(itemId) || itemId <= 0) {
    return NextResponse.json({ error: "Invalid itemId." }, { status: 400 });
  }
  if (!(await authorizeItem(itemId))) {
    return NextResponse.json({ error: "Item not found." }, { status: 404 });
  }

  const rawPartId = body.partId != null ? Number(body.partId) : null;
  const partId = rawPartId != null && Number.isInteger(rawPartId) && rawPartId > 0 ? rawPartId : null;
  const rawPos = Number(body.positionSec ?? 0);
  const rawDur = Number(body.durationSec ?? 0);
  const durationSec = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 0;
  const completed = Boolean(body.completed);
  const positionSec = completed
    ? 0
    : Number.isFinite(rawPos) && rawPos > 0
      ? Math.floor(rawPos)
      : 0;

  if (!completed && positionSec < MIN_WATCH_THRESHOLD_SEC) {
    return NextResponse.json({ ok: true, ignored: true });
  }

  await db.execute({
    sql: `INSERT INTO watch_history (item_id, part_id, position_sec, duration_sec, completed, watched_at)
          VALUES (?, ?, ?, ?, ?, now_text())
          ON CONFLICT (item_id) DO UPDATE SET
            part_id = COALESCE(excluded.part_id, watch_history.part_id),
            position_sec = excluded.position_sec,
            duration_sec = CASE WHEN excluded.duration_sec > 0 THEN excluded.duration_sec ELSE watch_history.duration_sec END,
            completed = excluded.completed,
            watched_at = now_text()`,
    args: [itemId, partId, positionSec, durationSec, completed ? 1 : 0],
  });

  return NextResponse.json(
    {
      ok: true,
      watch: {
        partId,
        positionSec,
        durationSec,
        completed,
        watchedAt: Date.now(),
      },
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}

export async function DELETE(req: NextRequest) {
  if (!(await isAppAuthenticated())) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  let body: Record<string, unknown> = {};
  try {
    const text = await req.text();
    if (text) body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  if (body.clearAll) {
    const space = body.space === "private" ? "private" : "main";
    const priv = space === "private" ? 1 : 0;
    if (priv === 1 && !(await canReadSpace(1))) {
      return NextResponse.json({ error: "Forbidden." }, { status: 403 });
    }
    await db.execute({
      sql: "DELETE FROM watch_history WHERE item_id IN (SELECT id FROM items WHERE is_private = ?)",
      args: [priv],
    });
    return NextResponse.json({ ok: true });
  }

  const itemId = Number(body.itemId ?? req.nextUrl.searchParams.get("itemId"));
  if (!Number.isInteger(itemId) || itemId <= 0) {
    return NextResponse.json({ error: "Invalid itemId." }, { status: 400 });
  }
  if (!(await authorizeItem(itemId, true))) {
    return NextResponse.json({ error: "Item not found." }, { status: 404 });
  }

  await db.execute({
    sql: "DELETE FROM watch_history WHERE item_id = ?",
    args: [itemId],
  });
  return NextResponse.json({ ok: true });
}
