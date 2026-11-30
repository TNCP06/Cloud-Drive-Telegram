import { loadInitialDrivePage, type RawSearchParams } from "@/lib/driveSsr";
import { DriveApp } from "@/components/DriveApp";

// Bookmarkable route for the Trash view (7-day purge countdown).
export const dynamic = "force-dynamic";

export default async function TrashPage({
  searchParams,
}: {
  searchParams: Promise<RawSearchParams>;
}) {
  const data = await loadInitialDrivePage("main", "trash", await searchParams);
  return <DriveApp {...data} />;
}
