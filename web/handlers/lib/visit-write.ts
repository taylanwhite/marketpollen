import { Prisma } from '@prisma/client';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { prisma } from './db.js';
import { scheduleInTransaction } from './follow-up.js';
import { completeOpenFollowUps, latestVisitWithBites } from './follow-up-sync.js';
import { reachoutToJson } from './contact-json.js';

export interface VisitInput {
  id?: string;
  date: string | Date;
  note: string;
  rawNotes?: string | null;
  createdBy?: string;
  type?: string;
  donation?: {
    freeBundletCard?: number;
    dozenBundtinis?: number;
    cake8inch?: number;
    cake10inch?: number;
    sampleTray?: number;
    bundtletTower?: number;
    customItems?: Record<string, number>;
    cakesDonatedNotes?: string;
    orderedFromUs?: boolean;
    followedUp?: boolean;
    noFollowUp?: boolean;
  };
}

export type VisitChange =
  | { action: 'add'; visit: VisitInput }
  | { action: 'edit'; visit: VisitInput; before: VisitInput };

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export class VisitConflict extends Error {}

function fields(visit: VisitInput) {
  const d = visit.donation ?? {};
  return {
    note: visit.note ?? '',
    free_bundlet_card: d.freeBundletCard ?? 0,
    dozen_bundtinis: d.dozenBundtinis ?? 0,
    cake_8inch: d.cake8inch ?? 0,
    cake_10inch: d.cake10inch ?? 0,
    sample_tray: d.sampleTray ?? 0,
    bundtlet_tower: d.bundtletTower ?? 0,
    cakes_donated_notes: d.cakesDonatedNotes || null,
    ordered_from_us: d.orderedFromUs === true,
    followed_up: !d.noFollowUp && d.followedUp === true,
    no_follow_up: d.noFollowUp === true,
    custom_donations: d.customItems && Object.keys(d.customItems).length ? d.customItems : Prisma.DbNull,
  };
}

// Apply just the fields the user changed. Accept a repeated write of the same
// value but preserve concurrent changes and surface conflicting edits.
function editFields(before: VisitInput, next: VisitInput, current: VisitInput) {
  const base = fields(before);
  const desired = fields(next);
  const saved = fields(current);
  const patch: Partial<typeof desired> = {};
  for (const key of Object.keys(base) as (keyof typeof base)[]) {
    if (isDeepStrictEqual(base[key], desired[key]) || isDeepStrictEqual(saved[key], desired[key])) continue;
    if (!isDeepStrictEqual(base[key], saved[key]))
      throw new VisitConflict('Visit changed on another device. Review before retrying.');
    Object.assign(patch, { [key]: desired[key] });
  }
  if ((patch.no_follow_up ?? saved.no_follow_up) && (patch.followed_up ?? saved.followed_up)) {
    throw new VisitConflict('Follow-up status changed on another device.');
  }
  return patch;
}

// Only the final appended row of a legacy full-history write is a new visit.
// Legacy edits have no original version to compare, so don't guess or replace history.
export function legacyAddition(rows: VisitInput[]): VisitChange {
  const visit = rows.at(-1);
  if (
    !visit ||
    !(visit.id?.startsWith('reach-') || (!visit.id && visit.type === 'email' && !visit.createdBy))
  ) {
    throw new VisitConflict('Older visit edit needs review. Reload the contact before editing.');
  }
  return { action: 'add', visit };
}

export async function writeVisit(
  contactId: string,
  uid: string,
  change: VisitChange,
  updates: Prisma.ContactUpdateInput,
  legacy: boolean,
) {
  const { visit } = change;
  if (!visit || !['add', 'edit'].includes(change.action) || (!legacy && !uuid.test(visit.id ?? ''))) {
    throw new VisitConflict('Missing visit identifier.');
  }
  const date = new Date(visit.date);
  if (!Number.isFinite(date.getTime())) throw new VisitConflict('Invalid visit date.');
  return prisma.$transaction(
    async (tx) => {
      // Serialize concurrent phones before checking identity and applying edits.
      const contact = await tx.$queryRaw<{ last_reachout_date: Date | null }[]>`
      SELECT last_reachout_date FROM contacts WHERE id = ${contactId}::uuid FOR UPDATE
    `;
      if (!contact.length) throw new VisitConflict('Contact no longer available.');
      const rows = await tx.reachout.findMany({ where: { contact_id: contactId } });
      const existing = rows.find((r) =>
        legacy ? r.date.getTime() === date.getTime() && r.created_by === uid : r.id === visit.id,
      );
      const wasFollowedUp = latestVisitWithBites(rows)?.followed_up === true;
      const newVisit = change.action === 'add';
      if (newVisit && existing) {
        if (
          existing.created_by !== uid ||
          existing.date.getTime() !== date.getTime() ||
          (legacy && !isDeepStrictEqual(fields(reachoutToJson(existing)), fields(visit)))
        ) {
          throw new VisitConflict('Another visit already uses this identifier or time.');
        }
        return { id: existing.id, isNewReachout: false };
      }

      const latest = Math.max(
        contact[0].last_reachout_date?.getTime() ?? 0,
        ...rows.map((r) => r.date.getTime()),
      );
      const current = date.getTime() >= latest;
      let saved;
      if (change.action === 'edit') {
        if (!existing || change.before?.id !== visit.id)
          throw new VisitConflict('Original visit unavailable. Review this edit.');
        const patch = editFields(change.before, visit, reachoutToJson(existing));
        saved = Object.keys(patch).length
          ? await tx.reachout.update({ where: { id: existing.id }, data: patch })
          : existing;
      } else {
        if (visit.createdBy && visit.createdBy !== uid)
          throw new VisitConflict('Return to the original account to save this visit.');
        saved = await tx.reachout.create({
          data: {
            id: legacy ? randomUUID() : visit.id,
            contact_id: contactId,
            date,
            created_by: uid,
            type: visit.type || 'other',
            raw_notes: visit.rawNotes ?? null,
            ...fields(visit),
          },
        });
        if (current) {
          await tx.contact.update({
            where: { id: contactId },
            data: { ...updates, last_reachout_date: date },
          });
        }
      }
      const after = [...rows.filter((r) => r.id !== saved.id), saved];
      const isNewReachout = newVisit && current;
      const stop = (!newVisit || current) && saved.no_follow_up && !existing?.no_follow_up;
      // Keep reminders in the same transaction. A failure rolls back the visit
      // too, so a successful retry can't skip a partially applied follow-up.
      if (!wasFollowedUp && latestVisitWithBites(after)?.followed_up) {
        await completeOpenFollowUps(contactId, tx);
      }
      if (stop) {
        await tx.calendarEvent.updateMany({
          where: { contact_id: contactId, type: 'followup', status: 'scheduled' },
          data: { status: 'cancelled', cancelled_at: new Date() },
        });
        await tx.followUpCadence.deleteMany({ where: { contact_id: contactId } });
        await tx.contact.update({
          where: { id: contactId },
          data: {
            suggested_follow_up_date: null,
            suggested_follow_up_method: null,
            suggested_follow_up_note: null,
            suggested_follow_up_priority: null,
          },
        });
      }
      if (isNewReachout) {
        await tx.calendarEvent.updateMany({
          where: { contact_id: contactId, status: 'scheduled', created_at: { lte: date } },
          data: { status: 'completed', completed_at: new Date() },
        });
        if (!stop) await scheduleInTransaction(tx, contactId, uid);
      }
      return { id: saved.id, isNewReachout };
    },
    { timeout: 15000 },
  );
}
