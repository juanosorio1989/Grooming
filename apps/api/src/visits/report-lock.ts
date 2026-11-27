import { MINUTE } from "@grooming/datetime";

/**
 * The report-edit lock (plan 05 "Report edits"): a visit's report and its
 * photos stay editable before publish and for 24 h after
 * `pet_visit.report_published_at` (equal to `visit_report.published_at`;
 * `publishReport` writes both). One rule for `PATCH /staff/visits/:id/report`,
 * `PATCH /staff/visits/:id/steps/:stage` and `DELETE /staff/media/:id`; callers pass the app clock (`new Date()`).
 */
export const REPORT_EDIT_WINDOW_MS = 24 * 60 * MINUTE;

/** Publish time + 24 h; null while unpublished (no deadline). */
export function reportEditableUntil(publishedAt: Date | null): Date | null {
  return publishedAt === null ? null : new Date(publishedAt.getTime() + REPORT_EDIT_WINDOW_MS);
}

/** True while unpublished, or strictly before publish time + 24 h. */
export function isReportEditable(publishedAt: Date | null, now: Date): boolean {
  return publishedAt === null || now.getTime() < publishedAt.getTime() + REPORT_EDIT_WINDOW_MS;
}
