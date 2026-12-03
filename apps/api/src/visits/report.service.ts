import { ConflictException, Injectable } from "@nestjs/common";
import type { AccessClaims, ReportPatch, ReportView } from "@grooming/contracts";
import type { VisitReport } from "@prisma/client";
import { AuditService } from "../audit/audit.service.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { TenancyService } from "../tenancy/tenancy.service.js";
import { OPEN_VISIT_STATUSES } from "./observations.service.js";
import { isReportEditable, reportEditableUntil } from "./report-lock.js";
import { VisitAccess } from "./visit-access.js";

/** Report fields as the view shows them; `lockAt` is `pet_visit.report_published_at` (the lock's clock). */
export function reportView(r: Pick<VisitReport, "summaryNote" | "recommendations" | "nextVisitWeeks" | "publishedAt">, lockAt: Date | null): ReportView {
  return {
    summaryNote: r.summaryNote,
    recommendations: r.recommendations,
    nextVisitWeeks: r.nextVisitWeeks,
    publishedAt: r.publishedAt ? r.publishedAt.toISOString() : null,
    editableUntil: reportEditableUntil(lockAt ?? r.publishedAt)?.toISOString() ?? null,
  };
}

/** Audit shape of a report: lengths and numbers only, never the text. */
const auditShape = (r: Pick<VisitReport, "summaryNote" | "recommendations" | "nextVisitWeeks">) => ({
  summaryNoteLength: r.summaryNote === null ? null : r.summaryNote.length,
  recommendationsLength: r.recommendations === null ? null : r.recommendations.length,
  nextVisitWeeks: r.nextVisitWeeks,
});

/** A blank string after trimming clears the field like null. */
const clean = (v: string | null): string | null => (v ? v : null);

/** Staff edits of the visit report card (summary, recommendations, next visit). */
@Injectable()
export class ReportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenancy: TenancyService,
    private readonly access: VisitAccess,
    private readonly audit: AuditService,
  ) {}

  /**
   * `PATCH /staff/visits/:id/report`. Access first (404). Transaction: lock
   * the visit. Unpublished (or no row yet): the visit must be
   * RECEIVED/IN_PROGRESS/READY (409 CONFLICT); the row is created or updated
   * without audit. Published: editable until `report_published_at + 24 h`
   * (else 409 REPORT_LOCKED), audited `visit_report.edit` with lengths and
   * `nextVisitWeeks` only. No outbox row and no realtime event.
   */
  async patch(p: AccessClaims, visitId: string, body: ReportPatch, ip: string | null): Promise<ReportView> {
    const orgId = await this.tenancy.getOrgId();
    await this.access.load(p, visitId);
    const data = {
      ...(body.summaryNote !== undefined ? { summaryNote: clean(body.summaryNote) } : {}),
      ...(body.recommendations !== undefined ? { recommendations: clean(body.recommendations) } : {}),
      ...(body.nextVisitWeeks !== undefined ? { nextVisitWeeks: body.nextVisitWeeks } : {}),
    };

    return this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const visit = await this.access.load(p, visitId, { tx, lock: true });
      const existing = await tx.visitReport.findFirst({ where: { petVisitId: visitId, organizationId: orgId } });
      const published = existing?.publishedAt != null || visit.reportPublishedAt !== null;

      if (!published) {
        if (!OPEN_VISIT_STATUSES.includes(visit.status)) {
          throw new ConflictException({ code: "CONFLICT", message: `The report cannot be edited on a ${visit.status} visit` });
        }
        const row = existing
          ? await tx.visitReport.update({ where: { petVisitId: visitId }, data })
          : await tx.visitReport.create({ data: { petVisitId: visitId, organizationId: orgId, ...data } });
        return reportView(row, null);
      }

      const lockAt = visit.reportPublishedAt ?? existing!.publishedAt;
      if (!isReportEditable(lockAt, now)) {
        throw new ConflictException({ code: "REPORT_LOCKED", message: "The report is locked (more than 24 h after publish)" });
      }
      // A published visit always has its row (publishReport upserts it); create defensively.
      const row = existing
        ? await tx.visitReport.update({ where: { petVisitId: visitId }, data })
        : await tx.visitReport.create({ data: { petVisitId: visitId, organizationId: orgId, publishedAt: lockAt, ...data } });
      await this.audit.record(
        {
          orgId,
          actorType: "STAFF",
          actorId: p.sub,
          action: "visit_report.edit",
          entity: "visit_report",
          entityId: visitId,
          before: existing ? auditShape(existing) : null,
          after: { visitId, publishedAt: row.publishedAt?.toISOString() ?? null, ...auditShape(row) },
          ip,
        },
        tx,
      );
      return reportView(row, lockAt);
    });
  }
}
