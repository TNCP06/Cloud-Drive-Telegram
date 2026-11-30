import { loadInitialDrivePage, type RawSearchParams } from "@/lib/driveSsr";
import { DriveApp } from "@/components/DriveApp";
import { PrivateLock } from "@/components/PrivateLock";
import { PrivateAutoLock } from "@/components/PrivateAutoLock";
import { isPrivateUnlocked } from "@/app/actions/private";

// The PIN-gated Private space. Data is fetched and rendered ONLY after the unlock
// cookie is present, so private metadata never reaches the client before the PIN.
export const dynamic = "force-dynamic";

export default async function PrivatePage({
  searchParams,
}: {
  searchParams: Promise<RawSearchParams>;
}) {
  if (!(await isPrivateUnlocked())) {
    return <PrivateLock />;
  }
  const data = await loadInitialDrivePage("private", "all", await searchParams);
  return (
    <>
      <PrivateAutoLock />
      <DriveApp {...data} space="private" privUnlocked />
    </>
  );
}
