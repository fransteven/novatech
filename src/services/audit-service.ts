import { db } from "@/db";
import { auditLogs } from "@/db/schema";
import type { AuditChannel, DbExecutor } from "./service-context";

type FieldChange = { old: unknown; new: unknown };

export interface RecordAuditInput {
  userId: string;
  userName: string;
  action: string;
  entityType: string;
  entityId: string;
  changes: Record<string, FieldChange>;
  channel?: AuditChannel;
  clientId?: string | null;
  draftId?: string | null;
}

export const recordAudit = async (
  {
    userId,
    userName,
    action,
    entityType,
    entityId,
    changes,
    channel = "ui",
    clientId = null,
    draftId = null,
  }: RecordAuditInput,
  dbOrTx: DbExecutor = db,
) => {
  await dbOrTx.insert(auditLogs).values({
    userId,
    userName,
    action,
    entityType,
    entityId,
    changes,
    channel,
    clientId,
    draftId,
  });
};
