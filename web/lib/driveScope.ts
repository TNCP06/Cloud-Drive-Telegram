import type { DriveSpace, DriveView } from "./types";

export const DRIVE_PAGE_SIZE = 600;

export function buildScopeKey(opts: {
  space: DriveSpace;
  view: DriveView;
  folderId: number | null;
  tagId: number | null;
  query: string;
}): string {
  const q = opts.query.trim().toLowerCase();
  return `${opts.space}|${opts.view}|${opts.folderId ?? "root"}|${opts.tagId ?? ""}|${q}`;
}
