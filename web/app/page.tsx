import { loadInitialDrivePage, type RawSearchParams } from "@/lib/driveSsr";
import { DriveApp } from "@/components/DriveApp";
import { isPrivateUnlocked } from "@/app/actions/private";

// Data berubah lewat bot/web actions → jangan cache statis.
export const dynamic = "force-dynamic";

export default async function Home({
  searchParams,
}: {
  searchParams: Promise<RawSearchParams>;
}) {
  // privUnlocked lets the client offer "Move to private" with an inline PIN prompt
  // instead of crashing in the server action when the unlock cookie is absent.
  const [sp, privUnlocked] = await Promise.all([searchParams, isPrivateUnlocked()]);
  const data = await loadInitialDrivePage("main", "all", sp);
  return <DriveApp {...data} privUnlocked={privUnlocked} />;
}
