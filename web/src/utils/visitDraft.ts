/**
 * Keeps the "Log a visit" form on the phone while it's being filled in.
 *
 * Without this, everything typed lived only on screen until Save: a page
 * reload lost it. Phones reload pages more than people expect (iPhone drops
 * a background tab when the marketer switches to Maps or the camera, the app
 * updates itself after a deploy, the app gets swiped closed), and a reload
 * with no service is the worst time to start over.
 *
 * Drafts live in IndexedDB, one per person and store, and are deleted with
 * everything else at sign-out.
 */

import { draftGet, draftPut, draftDelete } from './idb';

export interface VisitDraft<Form = unknown, Profile = unknown, Donation = unknown, Address = unknown, File = unknown> {
  version: 1;
  savedAt: number;
  /**
   * True while the form is on screen. Closing the form on purpose sets it
   * to false; a reload never gets the chance, so a draft still marked open
   * after a reload means "reopen the form", not just "fill it back in".
   */
  open: boolean;
  rawNotes: string;
  hasExtracted: boolean;
  form: Form;
  profile: Profile;
  includeDonation: boolean;
  donationData: Donation;
  selectedBusinessIds: string[];
  showNewBusiness: boolean;
  newBusinessName: string;
  newBusinessAddress: Address;
  newBusinessPlaceId: string | null;
  newBusinessPlaceName: string | null;
  hasBusinessCardDraft: boolean;
  pendingBusinessCardFile: File | null;
}

export function visitDraftKey(userId: string | null | undefined, storeId: string | null | undefined): string | null {
  return userId && storeId ? `visit:${userId}:${storeId}` : null;
}

export async function loadVisitDraft(key: string): Promise<VisitDraft | null> {
  try {
    const draft = await draftGet<VisitDraft>(key);
    return draft && draft.version === 1 ? draft : null;
  } catch {
    return null; // e.g. IndexedDB unavailable in a private window
  }
}

export async function saveVisitDraft(key: string, draft: VisitDraft): Promise<void> {
  try {
    await draftPut(key, draft);
  } catch (err) {
    console.warn('Could not keep visit draft on this device', err);
  }
}

export async function clearVisitDraft(key: string): Promise<void> {
  try {
    await draftDelete(key);
  } catch {
    // nothing to clear
  }
}

// ─── Unsaved work flag ────────────────────────────────────────────────────
// main.tsx asks this before reloading for a new version of the app, so an
// update never reloads the page out from under someone mid-visit.

let unsaved = false;

export function setHasUnsavedVisit(value: boolean): void {
  unsaved = value;
}

export function hasUnsavedVisit(): boolean {
  return unsaved;
}
