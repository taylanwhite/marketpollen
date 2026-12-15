import { useState, useEffect, useMemo, useRef, type ChangeEvent } from 'react';
import { api, type VisitWrite } from '../api/client';
import { useAuth } from '../contexts/AuthContext';
import { usePermissions } from '../contexts/PermissionContext';
import { useVoiceInput } from '../hooks/useVoiceInput';
import { extractBusinessCardInfo, extractContactInfo, generateFollowUpSuggestion } from '../utils/openai';
import { Reachout, DonationData, Business, SLUG_TO_FIELD } from '../types';
import { createEmptyDonation, calculateMouths } from '../utils/donationCalculations';
import { useCampaign } from '../contexts/CampaignContext';
import { useDonation } from '../contexts/DonationContext';
import { useOffline } from '../contexts/OfflineContext';
import { DonationProductFields } from './DonationProductFields';
import { ContactProfileFields } from './ContactProfileFields';
import {
  contactProfilePayload,
  emptyContactProfileExtras,
  type ContactProfileExtras,
} from '../utils/organizationTypes';
import { OnlineOnlyNotice } from './OnlineOnlyNotice';
import { dataUrlToPendingContactFile, type PendingContactFile } from '../utils/contactFiles';
import {
  Box,
  Button,
  Switch,
  FormControlLabel,
  Typography,
  Collapse,
  TextField,
  Chip,
  Stack,
  Autocomplete,
  CircularProgress,
  Alert,
  InputAdornment,
  ToggleButton,
  ToggleButtonGroup,
  IconButton,
  Tooltip,
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
} from '@mui/material';
import { type AddressData } from './AddressPicker';
import { useTheme, useMediaQuery } from '@mui/material';
import { PlaceMatchPicker, type PlaceResult } from './PlaceMatchPicker';
import { NearbyPlacesChips, type NearbyPlace } from './NearbyPlacesChips';
import { haptics } from '../utils/haptics';
import {
  Cake as CakeIcon,
  Mic as MicIcon,
  MicOff as MicOffIcon,
  AutoAwesome as AIIcon,
  Phone as PhoneIcon,
  Email as EmailIcon,
  EventAvailable as MeetingIcon,
  Sms as SmsIcon,
  HelpOutline as OtherIcon,
  Save as SaveIcon,
  Clear as ClearIcon,
  Business as BusinessIcon,
  Person as PersonIcon,
  Badge as BusinessCardIcon,
  Storefront as StorefrontIcon,
  Restore as RestoreIcon,
} from '@mui/icons-material';
import {
  visitDraftKey,
  loadVisitDraft,
  saveVisitDraft,
  clearVisitDraft,
  setHasUnsavedVisit,
  type VisitDraft,
} from '../utils/visitDraft';

type ReachoutType = 'meeting' | 'call' | 'email' | 'text' | 'other';

// Longest Save will wait for the AI follow-up note before saving without it.
const AI_NOTE_TIMEOUT_MS = 5_000;

type FormDraft = VisitDraft<FormState, ContactProfileExtras, DonationData, AddressData, PendingContactFile>;

function writeVisitDraft(key: string, draft: FormDraft, hasContent: boolean) {
  if (hasContent) saveVisitDraft(key, draft);
  else clearVisitDraft(key);
}

/** "3:12 PM" today, "Dec 8, 3:12 PM" on another day. */
function formatDraftTime(savedAt: number): string {
  const d = new Date(savedAt);
  const today = d.toDateString() === new Date().toDateString();
  return d.toLocaleString([], today
    ? { hour: 'numeric', minute: '2-digit' }
    : { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out')), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

interface ContactFormProps {
  onSuccess?: () => void;
  defaultBusinessId?: string;
}

interface FormState {
  name: string; // combined "First Last"; we split on save
  email: string;
  phone: string;
  personalDetails: string;
  reachoutNote: string;
  reachoutType: ReachoutType;
  followUpChoice: 'unset' | 'date' | 'none';
  followUpDate: string;
}

const FOLLOW_UP_PRESETS: { label: string; days: number }[] = [
  { label: '3 days', days: 3 },
  { label: '1 week', days: 7 },
  { label: '2 weeks', days: 14 },
  { label: '1 month', days: 30 },
];

const REACHOUT_TYPES: { value: ReachoutType; label: string; icon: React.ReactNode }[] = [
  { value: 'meeting', label: 'Visit', icon: <MeetingIcon fontSize="small" /> },
  { value: 'call', label: 'Call', icon: <PhoneIcon fontSize="small" /> },
  { value: 'text', label: 'Text', icon: <SmsIcon fontSize="small" /> },
  { value: 'email', label: 'Email', icon: <EmailIcon fontSize="small" /> },
  { value: 'other', label: 'Other', icon: <OtherIcon fontSize="small" /> },
];

function formatInputDate(daysFromNow: number): string {
  const date = new Date();
  date.setDate(date.getDate() + daysFromNow);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function parseFollowUpDate(value: string): Date {
  const [year, month, day] = value.split('-').map(Number);
  return new Date(year, (month || 1) - 1, day || 1, 12, 0, 0, 0);
}

function splitName(full: string): { firstName: string; lastName: string } {
  const trimmed = full.trim();
  if (!trimmed) return { firstName: '', lastName: '' };
  const parts = trimmed.split(/\s+/);
  if (parts.length === 1) return { firstName: parts[0], lastName: '' };
  return { firstName: parts[0], lastName: parts.slice(1).join(' ') };
}

// Phone cameras take very large photos (a Galaxy A17 shoots up to 50MP).
// Reading the original into a base64 data URL and decoding that kept several
// full-size copies in memory at once, which can make a low-memory Android
// phone close the app. Decode straight from the file instead, shrink it to
// 1600px, and free each big copy as soon as it is no longer needed.
async function readBusinessCardImage(file: File): Promise<string> {
  const maxSide = 1600;
  const objectUrl = URL.createObjectURL(file);
  const image = new Image();
  try {
    image.decoding = 'async';
    image.src = objectUrl;
    try {
      await image.decode();
    } catch {
      throw new Error('Could not load business card image');
    }
    const sourceWidth = image.naturalWidth;
    const sourceHeight = image.naturalHeight;
    if (!sourceWidth || !sourceHeight) throw new Error('Could not load business card image');

    const scale = Math.min(1, maxSide / Math.max(sourceWidth, sourceHeight));
    const width = Math.max(1, Math.round(sourceWidth * scale));
    const height = Math.max(1, Math.round(sourceHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Could not prepare business card image');
    ctx.drawImage(image, 0, 0, width, height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
    // Let the browser drop the canvas memory right away.
    canvas.width = 0;
    canvas.height = 0;
    return dataUrl;
  } finally {
    image.removeAttribute('src');
    URL.revokeObjectURL(objectUrl);
  }
}

export function ContactForm({ onSuccess, defaultBusinessId }: ContactFormProps) {
  const { userId } = useAuth();
  const { products } = useCampaign();
  const { permissions } = usePermissions();
  const savingToStore = permissions.accessibleStores.length > 1
    ? permissions.accessibleStores.find((store) => store.id === permissions.currentStoreId)?.name || null
    : null;
  const { triggerRefresh, setLastDonationMouths, bumpDataVersion } = useDonation();
  const { isOnline } = useOffline();
  const { transcript, interimTranscript, isListening, startListening, stopListening, clearTranscript, error: voiceError } = useVoiceInput();
  const theme = useTheme();
  // Match the Quick Reachout dialog: don't auto-focus the notes textarea on
  // mobile because that pops the on-screen keyboard the moment the sheet
  // opens — and our marketers almost always reach for the mic button first,
  // not the keyboard. Desktop users still get focus for typing speed.
  const isMobile = useMediaQuery(theme.breakpoints.down('sm'));

  const [businesses, setBusinesses] = useState<Business[]>([]);
  const [selectedBusinessIds, setSelectedBusinessIds] = useState<string[]>(defaultBusinessId ? [defaultBusinessId] : []);

  const [showNewBusiness, setShowNewBusiness] = useState(false);
  const [newBusinessName, setNewBusinessName] = useState('');
  const [newBusinessAddress, setNewBusinessAddress] = useState<AddressData>({ address: '', city: '', state: '', zipCode: '' });
  const [newBusinessPlaceId, setNewBusinessPlaceId] = useState<string | null>(null);
  // Name of the Google place the new business's link and address came from
  // (a Near-you chip or a business card). Renaming the business to something
  // else drops that link and address so they don't stick to another business.
  const newBusinessPlaceNameRef = useRef<string | null>(null);
  // The place picker was opened by Save: finish saving once a place is picked or skipped.
  const [saveAfterPick, setSaveAfterPick] = useState(false);

  /** Same business, allowing small edits like "Starbucks" → "Starbucks Coffee". */
  const sameBusinessName = (a: string, b: string) => {
    const norm = (v: string) => v.toLowerCase().replace(/^the\s+/, '').replace(/[^a-z0-9]/g, '');
    const x = norm(a);
    const y = norm(b);
    return !!x && !!y && (x.startsWith(y) || y.startsWith(x));
  };

  /** Forget the Google link and the address that came with it. */
  const clearNewBusinessPlace = () => {
    if (newBusinessPlaceNameRef.current == null) return;
    newBusinessPlaceNameRef.current = null;
    setNewBusinessPlaceId(null);
    setNewBusinessAddress({ address: '', city: '', state: '', zipCode: '' });
  };

  /** Set the new business's name; a different business no longer gets the old place's link or address. */
  const changeNewBusinessName = (name: string) => {
    setNewBusinessName(name);
    const placeName = newBusinessPlaceNameRef.current;
    if (placeName != null && !sameBusinessName(name, placeName)) clearNewBusinessPlace();
  };

  /** Fill the new business from a Google place (Near-you chip, business card match). */
  const fillNewBusinessFromPlace = (place: { name: string; placeId?: string | null; address?: string; city?: string; state?: string; zipCode?: string }) => {
    newBusinessPlaceNameRef.current = place.name;
    setNewBusinessName(place.name);
    setNewBusinessPlaceId(place.placeId || null);
    setNewBusinessAddress({
      address: place.address || '',
      city: place.city || '',
      state: place.state || '',
      zipCode: place.zipCode || '',
    });
  };
  const [showPlacePicker, setShowPlacePicker] = useState(false);
  const [creatingBusiness, setCreatingBusiness] = useState(false);

  const [rawNotes, setRawNotes] = useState('');
  const [hasExtracted, setHasExtracted] = useState(false);
  const [businessCardProcessing, setBusinessCardProcessing] = useState(false);
  const [businessCardMessage, setBusinessCardMessage] = useState('');
  const [hasBusinessCardDraft, setHasBusinessCardDraft] = useState(false);
  const [pendingBusinessCardFile, setPendingBusinessCardFile] = useState<PendingContactFile | null>(null);
  // Snapshot of whatever the user had typed when they last started dictating,
  // so the live transcript appends instead of overwriting their text.
  const typedPrefixRef = useRef<string>('');
  const businessCardInputRef = useRef<HTMLInputElement | null>(null);

  const [form, setForm] = useState<FormState>({
    name: '',
    email: '',
    phone: '',
    personalDetails: '',
    reachoutNote: '',
    reachoutType: 'meeting',
    followUpChoice: 'unset',
    followUpDate: '',
  });
  const [profile, setProfile] = useState<ContactProfileExtras>(emptyContactProfileExtras());

  const [includeDonation, setIncludeDonation] = useState(false);
  const [donationData, setDonationData] = useState<DonationData>(createEmptyDonation(products));

  const [suggestedDays, setSuggestedDays] = useState<number | null>(null);
  const [noFollowUpPromptOpen, setNoFollowUpPromptOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [aiProcessing, setAiProcessing] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState(false);
  const [successMessage, setSuccessMessage] = useState('Saved!');

  // ─── Keep the form on this phone while it's filled in ──────────────────
  // So a page reload (iPhone dropping a background tab, an app update, the
  // app being swiped closed) doesn't lose the visit. See utils/visitDraft.ts.
  const draftKey = visitDraftKey(userId, permissions.currentStoreId);
  // The key whose draft has been looked up. Nothing is written before then,
  // or the empty form would overwrite the draft about to be restored.
  const [draftLoadedFor, setDraftLoadedFor] = useState<string | null>(null);
  const [restoredDraftAt, setRestoredDraftAt] = useState<number | null>(null);
  const latestDraftRef = useRef<{ key: string; draft: FormDraft; hasContent: boolean } | null>(null);

  useEffect(() => {
    if (!draftKey) return;
    let cancelled = false;
    loadVisitDraft(draftKey).then((saved) => {
      if (cancelled) return;
      if (saved) {
        const d = saved as FormDraft;
        setRawNotes(d.rawNotes);
        // Keep the fields open if going offline already opened them.
        setHasExtracted((shown) => shown || d.hasExtracted);
        setForm(d.form);
        setProfile(d.profile);
        setIncludeDonation(d.includeDonation);
        setDonationData(d.donationData);
        setSelectedBusinessIds(d.selectedBusinessIds);
        setShowNewBusiness(d.showNewBusiness);
        setNewBusinessName(d.newBusinessName);
        setNewBusinessAddress(d.newBusinessAddress);
        setNewBusinessPlaceId(d.newBusinessPlaceId);
        newBusinessPlaceNameRef.current = d.newBusinessPlaceName;
        setHasBusinessCardDraft(d.hasBusinessCardDraft);
        setPendingBusinessCardFile(d.pendingBusinessCardFile);
        setRestoredDraftAt(d.savedAt);
      }
      setDraftLoadedFor(draftKey);
    });
    return () => {
      cancelled = true;
    };
  }, [draftKey]);

  // Anything the marketer typed or chose. A business picked on its own (the
  // Contacts page pre-fills one) isn't worth keeping.
  const hasDraftContent = Boolean(
    rawNotes.trim() ||
    form.name.trim() ||
    form.email.trim() ||
    form.phone.trim() ||
    form.personalDetails.trim() ||
    form.reachoutNote.trim() ||
    form.followUpChoice !== 'unset' ||
    newBusinessName.trim() ||
    includeDonation ||
    pendingBusinessCardFile
  );

  useEffect(() => {
    if (!draftKey || draftLoadedFor !== draftKey) return;
    const draft: FormDraft = {
      version: 1,
      savedAt: Date.now(),
      open: true,
      rawNotes,
      hasExtracted,
      form,
      profile,
      includeDonation,
      donationData,
      selectedBusinessIds,
      showNewBusiness,
      newBusinessName,
      newBusinessAddress,
      newBusinessPlaceId,
      newBusinessPlaceName: newBusinessPlaceNameRef.current,
      hasBusinessCardDraft,
      pendingBusinessCardFile,
    };
    latestDraftRef.current = { key: draftKey, draft, hasContent: hasDraftContent };
    setHasUnsavedVisit(hasDraftContent);
    const timer = setTimeout(() => {
      if (latestDraftRef.current?.draft === draft) writeVisitDraft(draftKey, draft, hasDraftContent);
    }, 400);
    return () => clearTimeout(timer);
  }, [
    draftKey, draftLoadedFor, hasDraftContent, rawNotes, hasExtracted, form, profile, includeDonation,
    donationData, selectedBusinessIds, showNewBusiness, newBusinessName, newBusinessAddress,
    newBusinessPlaceId, hasBusinessCardDraft, pendingBusinessCardFile,
  ]);

  useEffect(() => {
    // Write right away when the app goes to the background: the phone may
    // drop the page before the short wait above is over.
    const flush = () => {
      const latest = latestDraftRef.current;
      if (latest) writeVisitDraft(latest.key, latest.draft, latest.hasContent);
    };
    const onVisibility = () => {
      if (document.hidden) flush();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', flush);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', flush);
      // Closed on purpose: keep what was typed for next time, but don't
      // reopen the form by itself.
      const latest = latestDraftRef.current;
      if (latest) writeVisitDraft(latest.key, { ...latest.draft, open: false }, latest.hasContent);
      setHasUnsavedVisit(false);
    };
  }, []);

  // Hydrate the businesses list whenever the active store changes
  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!permissions.currentStoreId) {
        setBusinesses([]);
        return;
      }
      try {
        const list = await api.get<Business[]>(`/businesses?storeId=${permissions.currentStoreId}`);
        if (cancelled) return;
        const sorted = list
          .map((b) => ({ ...b, createdAt: b.createdAt instanceof Date ? b.createdAt : new Date(b.createdAt) }))
          .sort((a, b) => a.name.localeCompare(b.name));
        setBusinesses(sorted);
      } catch (err) {
        console.error('Error loading businesses:', err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [permissions.currentStoreId]);

  // When dictation starts, snapshot whatever the user typed first; then
  // append the live transcript to that snapshot instead of overwriting.
  useEffect(() => {
    if (isListening) {
      // Snapshot only on the rising edge of isListening
      typedPrefixRef.current = rawNotes;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isListening]);

  useEffect(() => {
    if (!transcript && !interimTranscript) return;
    const live = interimTranscript ? `${transcript} ${interimTranscript}`.trim() : transcript;
    const prefix = typedPrefixRef.current;
    const sep = prefix && !prefix.endsWith(' ') && !prefix.endsWith('\n') ? ' ' : '';
    setRawNotes(prefix ? `${prefix}${sep}${live}` : live);
  }, [transcript, interimTranscript]);

  // Make sure speech recognition doesn't keep running if the form unmounts
  // (e.g. user dismisses the QuickAddDialog mid-dictation).
  useEffect(() => {
    return () => {
      if (isListening) stopListening();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // If the marketer is offline (or loses signal mid-form), AI extraction can't
  // run — but we don't want to leave them staring at a "Extract with AI" button
  // that will fail. Auto-reveal the manual review fields so they can fill the
  // form by hand and save normally. The save chain queues to the outbox.
  // We also flip the mic off — it depends on cloud speech recognition.
  useEffect(() => {
    if (!isOnline) {
      setHasExtracted(true);
      if (isListening) stopListening();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOnline]);

  const selectedBusinesses = useMemo(
    () => businesses.filter((business) => selectedBusinessIds.includes(business.id)),
    [businesses, selectedBusinessIds]
  );

  const totalMouths = useMemo(
    () => (includeDonation ? calculateMouths(donationData, products) : 0),
    [includeDonation, donationData, products]
  );

  const handleProcess = async () => {
    if (!rawNotes.trim() && !hasBusinessCardDraft) {
      setError('Tell me about your visit first — type or dictate above.');
      return;
    }
    if (!rawNotes.trim() && hasBusinessCardDraft) {
      setHasBusinessCardDraft(false);
      setHasExtracted(true);
      return;
    }
    setError('');
    setAiProcessing(true);
    try {
      const activeProducts = products.filter((p) => p.isActive).map((p) => ({
        slug: p.slug,
        name: p.name,
        mouthValue: p.mouthValue,
      }));
      const extracted = await extractContactInfo(rawNotes, activeProducts);

      const combinedName = [extracted.firstName, extracted.lastName].filter(Boolean).join(' ').trim();
      setForm((prev) => ({
        ...prev,
        name: combinedName || prev.name,
        email: extracted.email || prev.email,
        phone: extracted.phone || prev.phone,
        personalDetails: extracted.personalDetails || prev.personalDetails,
        reachoutNote: extracted.reachoutNote || prev.reachoutNote,
        reachoutType: (extracted.reachoutType as ReachoutType) || prev.reachoutType,
      }));
      if (extracted.suggestedFollowUpDays) setSuggestedDays(extracted.suggestedFollowUpDays);

      // Auto-match the business by fuzzy name
      if (extracted.businessName) {
        const target = extracted.businessName.toLowerCase();
        const match = businesses.find((b) => {
          const n = b.name.toLowerCase();
          return n === target || n.includes(target) || target.includes(n);
        });
        if (match) {
          setSelectedBusinessIds((current) => current.includes(match.id) ? current : [...current, match.id]);
          setShowNewBusiness(false);
        } else {
          setShowNewBusiness(true);
          changeNewBusinessName(extracted.businessName);
        }
      }

      // Carry the AI-extracted address into the "new business" payload so it
      // gets saved if the user creates the business without picking a Place.
      if ((extracted.address || extracted.city || extracted.state || extracted.zipCode) && newBusinessPlaceNameRef.current == null) {
        setNewBusinessAddress((prev) => ({
          address: extracted.address || prev.address,
          city: extracted.city || prev.city,
          state: extracted.state || prev.state,
          zipCode: extracted.zipCode || prev.zipCode,
        }));
      }

      // Donation detection: trust the AI's extracted donation, fall back to keyword scan
      const donationKeywords = ['gave', 'gave away', 'gave them', 'gave her', 'gave him', 'for free', 'free', 'donated', 'sample', 'treat', 'gift', 'complimentary', 'bundt cake', 'bundtlet', 'bundtini', 'cake', 'coupon', 'tower'];
      const notesLower = rawNotes.toLowerCase();
      const hasDonationKeywords = donationKeywords.some((k) => notesLower.includes(k));

      if (extracted.donation || hasDonationKeywords) {
        setIncludeDonation(true);
        if (extracted.donation) {
          const d = extracted.donation;
          const customItems: Record<string, number> = {};
          for (const product of products.filter((p) => p.isActive)) {
            if (!SLUG_TO_FIELD[product.slug] && typeof d[product.slug] === 'number' && (d[product.slug] as number) > 0) {
              customItems[product.id] = d[product.slug] as number;
            }
          }
          setDonationData({
            freeBundletCard: (d.freeBundletCard as number) ?? 0,
            dozenBundtinis: (d.dozenBundtinis as number) ?? 0,
            cake8inch: (d.cake8inch as number) ?? 0,
            cake10inch: (d.cake10inch as number) ?? 0,
            sampleTray: (d.sampleTray as number) ?? 0,
            bundtletTower: (d.bundtletTower as number) ?? 0,
            customItems: Object.keys(customItems).length > 0 ? customItems : undefined,
            cakesDonatedNotes: (d.cakesDonatedNotes as string) || '',
            orderedFromUs: (d.orderedFromUs as boolean) ?? false,
            followedUp: (d.followedUp as boolean) ?? false,
            noFollowUp: false,
          });
        }
      }

      setHasBusinessCardDraft(false);
      setHasExtracted(true);
    } catch (err) {
      console.error('AI extraction error:', err);
      setError('AI processing failed. You can fill the fields in manually below.');
      setHasBusinessCardDraft(false);
      setHasExtracted(true);
    } finally {
      setAiProcessing(false);
    }
  };

  const stageBusinessFromExtractedCard = async (extracted: {
    businessName?: string;
    address?: string;
    city?: string;
    state?: string;
    zipCode?: string;
  }) => {
    if (!extracted.businessName) return;

    const target = extracted.businessName.toLowerCase();
    const match = businesses.find((b) => {
      const n = b.name.toLowerCase();
      return n === target || n.includes(target) || target.includes(n);
    });

    if (match) {
      setSelectedBusinessIds((current) => current.includes(match.id) ? current : [...current, match.id]);
      setShowNewBusiness(false);
      setBusinessCardMessage(`Matched existing business: ${match.name}`);
      return;
    }

    setShowNewBusiness(true);
    newBusinessPlaceNameRef.current = null;
    setNewBusinessName(extracted.businessName);
    setNewBusinessAddress({
      address: extracted.address || '',
      city: extracted.city || '',
      state: extracted.state || '',
      zipCode: extracted.zipCode || '',
    });
    setNewBusinessPlaceId(null);

    try {
      const lookup = await api.post<{ places: PlaceResult[] }>('/places-lookup', {
        name: extracted.businessName,
        address: extracted.address || undefined,
        city: extracted.city || undefined,
        state: extracted.state || undefined,
        zipCode: extracted.zipCode || undefined,
        // Cards without an address still match the branch near this store.
        storeId: permissions.currentStoreId || undefined,
      });
      const place = lookup.places?.[0];
      if (!place) {
        setBusinessCardMessage(`Ready to create new business: ${extracted.businessName}`);
        return;
      }
      fillNewBusinessFromPlace({
        name: place.name || extracted.businessName,
        placeId: place.placeId,
        address: place.address || extracted.address || '',
        city: place.city || extracted.city || '',
        state: place.state || extracted.state || '',
        zipCode: place.zipCode || extracted.zipCode || '',
      });
      setBusinessCardMessage(`Found Google Place for ${place.name}. It will be linked when you save.`);
    } catch (err) {
      console.warn('Business card place lookup failed:', err);
      setBusinessCardMessage(`Ready to create new business: ${extracted.businessName}`);
    }
  };

  const handleBusinessCardUpload = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setError('Upload a photo or image of a business card.');
      return;
    }
    if (!isOnline) {
      setError('Business card upload needs service. You can still type the details manually.');
      setHasExtracted(true);
      return;
    }

    setError('');
    setBusinessCardMessage('');
    setBusinessCardProcessing(true);
    try {
      const imageDataUrl = await readBusinessCardImage(file);
      const extracted = await extractBusinessCardInfo(imageDataUrl);
      const combinedName = [extracted.firstName, extracted.lastName].filter(Boolean).join(' ').trim();
      const noteParts = [
        extracted.reachoutNote || 'Contact was created via uploaded business card.',
        extracted.title ? `Title: ${extracted.title}.` : '',
        extracted.website ? `Website: ${extracted.website}.` : '',
      ].filter(Boolean);

      const cardNotes = noteParts.join(' ');
      setRawNotes((prev) => {
        const existing = prev.trim();
        if (cardNotes && existing) return `${cardNotes}\n\n${existing}`;
        return cardNotes || existing;
      });
      setPendingBusinessCardFile(dataUrlToPendingContactFile({
        name: file.name || 'Business card.jpg',
        dataUrl: imageDataUrl,
        mimeType: 'image/jpeg',
        size: file.size,
      }));
      setForm((prev) => ({
        ...prev,
        name: combinedName || prev.name,
        email: extracted.email || prev.email,
        phone: extracted.phone || prev.phone,
        personalDetails: extracted.personalDetails || prev.personalDetails,
        reachoutNote: noteParts.join(' ') || prev.reachoutNote,
        reachoutType: 'other',
      }));
      if (extracted.suggestedFollowUpDays) setSuggestedDays(extracted.suggestedFollowUpDays);
      setIncludeDonation(false);
      setDonationData(createEmptyDonation(products));
      await stageBusinessFromExtractedCard(extracted);
      setHasBusinessCardDraft(true);
      setHasExtracted(false);
      setBusinessCardMessage('Business card extracted. Add any notes by typing or dictating, then tap Extract with AI.');
    } catch (err) {
      console.error('Business card extraction error:', err);
      setError('Could not read that business card. You can type the details manually below.');
      setHasExtracted(true);
    } finally {
      setBusinessCardProcessing(false);
    }
  };

  const handleClear = () => {
    setRestoredDraftAt(null);
    setRawNotes('');
    setHasExtracted(false);
    setForm({
      name: '',
      email: '',
      phone: '',
      personalDetails: '',
      reachoutNote: '',
      reachoutType: 'meeting',
      followUpChoice: 'unset',
      followUpDate: '',
    });
    setProfile(emptyContactProfileExtras());
    setSuggestedDays(null);
    setIncludeDonation(false);
    setDonationData(createEmptyDonation(products));
    setError('');
    setBusinessCardMessage('');
    setHasBusinessCardDraft(false);
    setPendingBusinessCardFile(null);
    setSuccess(false);
    setSelectedBusinessIds(defaultBusinessId ? [defaultBusinessId] : []);
    setShowNewBusiness(false);
    setNewBusinessName('');
    setNewBusinessAddress({ address: '', city: '', state: '', zipCode: '' });
    setNewBusinessPlaceId(null);
    newBusinessPlaceNameRef.current = null;
    typedPrefixRef.current = '';
    clearTranscript();
    if (isListening) stopListening();
  };

  const handleCreateBusiness = () => {
    if (!newBusinessName.trim()) {
      setError('Business name is required');
      return;
    }
    if (!permissions.currentStoreId) {
      setError('Please select a store first');
      return;
    }
    setError('');
    setShowPlacePicker(true);
  };

  const createBusinessRecord = async (place?: { placeId: string; address?: string; city?: string; state?: string; zipCode?: string }): Promise<string> => {
    if (!newBusinessName.trim()) {
      throw new Error('Business name is required');
    }
    if (!permissions.currentStoreId) {
      throw new Error('Please select a store first');
    }
    const storeId = permissions.currentStoreId;
    // Generate the id client-side so the queued POST is idempotent on retry
    // and we can keep working offline.
    const newId = crypto.randomUUID();
    const optimistic: Business = {
      id: newId,
      storeId,
      name: newBusinessName.trim(),
      // A picked Google Place is the better source for the address than
      // whatever was typed or guessed from the notes.
      address: place?.address || newBusinessAddress.address || undefined,
      city: place?.city || newBusinessAddress.city || undefined,
      state: place?.state || newBusinessAddress.state || undefined,
      zipCode: place?.zipCode || newBusinessAddress.zipCode || undefined,
      placeId: place?.placeId || newBusinessPlaceId || undefined,
      createdAt: new Date(),
      createdBy: userId || '',
    };

    await api.queuePost(`/businesses?storeId=${storeId}`, {
      id: newId,
      name: optimistic.name,
      address: optimistic.address,
      city: optimistic.city,
      state: optimistic.state,
      zipCode: optimistic.zipCode,
      placeId: optimistic.placeId,
    }, { label: `New business · ${optimistic.name}` });

    // Optimistically add the business to the picker so the user can keep
    // working before the server replies.
    setBusinesses((prev) => {
      if (prev.some((b) => b.id === newId)) return prev;
      return [...prev, optimistic].sort((a, b) => a.name.localeCompare(b.name));
    });
    return newId;
  };

  const finishCreateBusiness = async (place?: PlaceResult) => {
    setCreatingBusiness(true);
    setError('');
    try {
      const newId = await createBusinessRecord(place);
      setSelectedBusinessIds((current) => current.includes(newId) ? current : [...current, newId]);
      setNewBusinessName('');
      setNewBusinessAddress({ address: '', city: '', state: '', zipCode: '' });
      setNewBusinessPlaceId(null);
      newBusinessPlaceNameRef.current = null;
      setShowNewBusiness(false);
      setShowPlacePicker(false);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to create business';
      setError(message);
    } finally {
      setCreatingBusiness(false);
    }
  };

  /**
   * Save the visit. A new business with no Google place yet is looked up
   * first (the same "which one is it?" picker as Create), so it gets a real
   * address with city and ZIP; the picker then calls back with `place` or
   * `skipLookup`. Offline, it saves with whatever address is known.
   */
  const handleSubmit = async (opts: { place?: PlaceResult; skipLookup?: boolean } = {}) => {
    setError('');
    setSuccess(false);

    if (!userId) {
      setError('You must be logged in to save a visit');
      return;
    }
    if (!permissions.currentStoreId) {
      setError('Please select a store first');
      return;
    }
    if (form.followUpChoice === 'unset' || (form.followUpChoice === 'date' && !form.followUpDate)) {
      setError('Pick a follow-up date before saving. If there is truly nothing to plan, choose no follow-up.');
      return;
    }
    if (showNewBusiness && newBusinessName.trim() && !newBusinessPlaceId && !opts.place && !opts.skipLookup && isOnline) {
      setSaveAfterPick(true);
      setShowPlacePicker(true);
      return;
    }

    setLoading(true);
    try {
      const now = new Date();
      const { firstName, lastName } = splitName(form.name);
      const storeId = permissions.currentStoreId;
      let businessIdsForSave = [...selectedBusinessIds];
      if (showNewBusiness && newBusinessName.trim()) {
        const createdBusinessId = await createBusinessRecord(opts.place);
        businessIdsForSave = [...businessIdsForSave, createdBusinessId];
        setSelectedBusinessIds(businessIdsForSave);
        setNewBusinessName('');
        setNewBusinessAddress({ address: '', city: '', state: '', zipCode: '' });
        setNewBusinessPlaceId(null);
        newBusinessPlaceNameRef.current = null;
        setShowNewBusiness(false);
      }
      if (businessIdsForSave.length === 0) {
        throw new Error('Pick or create a business for this contact first');
      }
      const businessIdForSave = businessIdsForSave[0];
      const contactName = `${firstName} ${lastName}`.trim() || form.email || 'New contact';
      const skipFollowUp = form.followUpChoice === 'none';

      // Client-generate everything that previously required server-side ids,
      // so the entire save chain can survive a network drop.
      const newContactId = crypto.randomUUID();
      const reachoutLogEventId = crypto.randomUUID();
      const initialReachout: Reachout = {
        id: crypto.randomUUID(),
        date: now,
        note: form.reachoutNote || rawNotes || 'Initial contact',
        rawNotes: rawNotes || null,
        createdBy: userId,
        type: form.reachoutType,
        donation: includeDonation
          ? {
              ...donationData,
              noFollowUp: skipFollowUp,
              followedUp: skipFollowUp ? false : donationData.followedUp,
            }
          : undefined,
      };

      // The marketer's follow-up date is the one that lands on the planning
      // tab. AI can still draft the note and method, but it does not move the date.
      let suggestedFollowUpDate: Date | null = null;
      let suggestedFollowUpMethod: 'email' | 'call' | 'meeting' | 'text' | 'other' | null = null;
      let suggestedFollowUpNote: string | null = null;
      let suggestedFollowUpPriority: 'low' | 'medium' | 'high' | null = null;

      if (!skipFollowUp && form.followUpDate) {
        suggestedFollowUpDate = parseFollowUpDate(form.followUpDate);
        suggestedFollowUpPriority = 'medium';
        suggestedFollowUpMethod = form.email ? 'email' : form.phone ? 'call' : 'meeting';
        try {
          // The phone reports "online" even on one dead bar, so go by our own
          // reachability check, and never let the note hold up the save.
          if (isOnline) {
            const aiSuggestion = await withTimeout(generateFollowUpSuggestion({
              firstName: firstName || undefined,
              lastName: lastName || undefined,
              reachouts: [
                {
                  date: initialReachout.date,
                  note: initialReachout.note || '',
                  type: initialReachout.type || 'other',
                  donation: initialReachout.donation,
                },
              ],
              personalDetails: form.personalDetails || undefined,
              status: 'new',
              email: form.email || undefined,
              phone: form.phone || undefined,
            }), AI_NOTE_TIMEOUT_MS);
            suggestedFollowUpMethod = aiSuggestion.suggestedMethod || suggestedFollowUpMethod;
            suggestedFollowUpNote = aiSuggestion.message || null;
            suggestedFollowUpPriority = aiSuggestion.priority || 'medium';
          }
        } catch (aiErr) {
          console.warn('AI follow-up note failed, keeping the chosen date:', aiErr);
        }
      }

      // Persist the whole chain before sending even the first request.
      const writes: VisitWrite[] = [];
      writes.push({ method: 'POST', path: `/contacts?storeId=${storeId}`, body: {
        id: newContactId,
        businessId: businessIdForSave,
        firstName: firstName || null,
        lastName: lastName || null,
        email: form.email || null,
        phone: form.phone || null,
        personalDetails: form.personalDetails || null,
        status: 'new',
        businessIds: businessIdsForSave,
        ...contactProfilePayload(profile),
      }, label: `New contact · ${contactName}` });

      if (pendingBusinessCardFile) {
        writes.push({ method: 'POST', path: `/contacts/${newContactId}/files`, body: {
          id: pendingBusinessCardFile.id,
          name: pendingBusinessCardFile.name,
          dataUrl: pendingBusinessCardFile.dataUrl,
          mimeType: pendingBusinessCardFile.mimeType,
          size: pendingBusinessCardFile.size,
        }, label: `Attach file · ${pendingBusinessCardFile.name}` });
      }

      // Attach the initial visit and its follow-up suggestion.
      writes.push({ method: 'PATCH', path: `/contacts/${newContactId}`, body: {
        suggestedFollowUpDate: suggestedFollowUpDate ? suggestedFollowUpDate.toISOString() : null,
        suggestedFollowUpMethod: suggestedFollowUpMethod || null,
        suggestedFollowUpNote: suggestedFollowUpNote || null,
        suggestedFollowUpPriority: suggestedFollowUpPriority || null,
        lastReachoutDate: now.toISOString(),
        visitChange: { action: 'add', visit: initialReachout },
      }, label: `Log visit · ${contactName}` });

      // Step 4 — log the reachout on the calendar so it appears in history
      if (form.reachoutNote || rawNotes) {
        const normalizedNow = new Date(now);
        normalizedNow.setHours(0, 0, 0, 0);
        writes.push({ method: 'POST', path: `/calendar-events?storeId=${storeId}`, body: {
          id: reachoutLogEventId,
          title: `Reachout: ${firstName || lastName || 'New Contact'}`,
          description: form.reachoutNote || rawNotes || null,
          date: normalizedNow.toISOString(),
          type: 'reachout',
          contactId: newContactId,
          businessId: businessIdForSave,
          priority: 'medium',
          status: 'completed',
          createdBy: userId,
        }, label: `Reachout log · ${contactName}` });
      }

      // Step 5 — schedule the follow-up event. Creating this event is what
      // emails the marketer, so a "no follow-up" donation must not post it.
      if (!skipFollowUp && suggestedFollowUpDate) {
        const followUpEventId = crypto.randomUUID();
        const normalizedDate = new Date(suggestedFollowUpDate);
        normalizedDate.setHours(0, 0, 0, 0);
        writes.push({ method: 'POST', path: `/calendar-events?storeId=${storeId}`, body: {
          id: followUpEventId,
          title: `Follow-up: ${contactName}`,
          description: suggestedFollowUpNote || `Follow up with ${contactName}`,
          date: normalizedDate.toISOString(),
          type: 'followup',
          contactId: newContactId,
          businessId: businessIdForSave,
          priority: suggestedFollowUpPriority || 'medium',
          status: 'scheduled',
          createdBy: userId,
        }, label: `Schedule follow-up · ${contactName}` });
      }

      // The same transaction replaces this draft with its queued writes.
      // A visibility change or unmount must not restore the submitted form.
      const submitted = latestDraftRef.current;
      latestDraftRef.current = null;
      let savedOffline: boolean;
      try {
        savedOffline = (await api.saveVisit(writes, userId, draftKey ?? undefined)) === null;
      } catch (err) {
        latestDraftRef.current = submitted;
        if (submitted) writeVisitDraft(submitted.key, submitted.draft, submitted.hasContent);
        throw err;
      }

      // Donation tracker animation (only when mouths were actually given)
      if (!savedOffline && includeDonation && totalMouths > 0) {
        setLastDonationMouths(totalMouths);
        triggerRefresh();
      }
      // Broadcast "data has changed" so any visible page reloads under us
      bumpDataVersion();

      // Tailor the success toast to what actually happened
      const parts: string[] = [];
      if (savedOffline) {
        parts.push('Saved on this device · pending sync');
      } else {
        parts.push('Saved');
      }
      if (!savedOffline && includeDonation && totalMouths > 0) {
        parts.push(`${totalMouths} bites logged`);
      }
      parts.push(
        skipFollowUp
          ? 'no follow-up'
          : `follow-up ${parseFollowUpDate(form.followUpDate).toLocaleDateString()}`
      );
      handleClear();
      setSuccessMessage(parts.join(' · '));
      setSuccess(true);
      haptics.success();
      onSuccess?.();
      setTimeout(() => setSuccess(false), 4000);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to save visit';
      setError(message);
      haptics.error();
    } finally {
      setLoading(false);
    }
  };

  // Whether the user has dictated/typed at least *something* worth processing
  const hasNotes = rawNotes.trim().length > 0 || hasBusinessCardDraft;

  const handleNearbyPlaceTap = (place: NearbyPlace) => {
    // Drop the business name into the raw notes so AI extraction picks it up.
    const prefix = `Visited ${place.name}. `;
    setRawNotes((prev) => (prev.trim() ? `${prefix}${prev}` : prefix));

    // A business the store already has: select it instead of creating a copy.
    const businessId = place.businessId;
    if (businessId) {
      setSelectedBusinessIds((current) => current.includes(businessId) ? current : [...current, businessId]);
      setShowNewBusiness(false);
      return;
    }

    setShowNewBusiness(true);
    fillNewBusinessFromPlace(place);
  };

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      {/* Top-of-form offline notice — explains exactly which features are
          paused and reassures the marketer that their typing/save still
          works. The global ribbon in MainLayout covers the "you have no
          signal" headline; this one details the QuickAdd-specific impact. */}
      <OnlineOnlyNotice
        feature="AI fields & dictation"
        message="No service — AI fields and dictation are paused. Type your visit below and tap Save; it'll sync when you're back."
      />

      {restoredDraftAt && (
        <Alert
          severity="info"
          icon={<RestoreIcon fontSize="small" />}
          action={
            <Button color="inherit" size="small" onClick={handleClear} disabled={loading} sx={{ whiteSpace: 'nowrap' }}>
              Start over
            </Button>
          }
          sx={{ alignItems: 'center' }}
        >
          Picked up your unsaved visit from {formatDraftTime(restoredDraftAt)}.
        </Alert>
      )}

      {/* With more than one store, say which one this visit is saved to. */}
      {savingToStore && (
        <Typography variant="body2" color="text.secondary" sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mb: -1 }}>
          <StorefrontIcon sx={{ fontSize: 18 }} />
          <span>Saving to <strong>{savingToStore}</strong></span>
        </Typography>
      )}

      {/* Nearby business suggestions (geolocation-based, opt-in via browser prompt) */}
      <NearbyPlacesChips
        storeId={permissions.currentStoreId}
        onSelect={handleNearbyPlaceTap}
      />

      <Box>
        <input
          ref={businessCardInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          hidden
          onChange={handleBusinessCardUpload}
        />
        <Button
          variant="outlined"
          fullWidth
          startIcon={businessCardProcessing ? <CircularProgress size={18} /> : <BusinessCardIcon />}
          onClick={() => businessCardInputRef.current?.click()}
          disabled={!isOnline || loading || aiProcessing || businessCardProcessing}
          sx={{
            borderColor: 'rgba(245, 200, 66, 0.8)',
            color: '#2d2d2d',
            fontWeight: 700,
            py: 1.25,
            '&:hover': { borderColor: '#e8b923', bgcolor: 'rgba(245, 200, 66, 0.12)' },
          }}
        >
          {businessCardProcessing ? 'Reading business card…' : 'Upload business card'}
        </Button>
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.75 }}>
          Snap or upload a card, then add notes by typing or dictating before review.
        </Typography>
      </Box>

      {/* Step 1: dictate / type the visit */}
      <Box>
        <TextField
          value={rawNotes}
          onChange={(e) => setRawNotes(e.target.value)}
          placeholder={hasBusinessCardDraft
            ? 'Add notes about this contact, conversation, bites, or next step.'
            : 'e.g. "Visited Sarah at Lewis Bank, dropped off a sample tray. She loves hiking. Wants to chat about a corporate order next week."'}
          multiline
          minRows={4}
          maxRows={10}
          fullWidth
          autoFocus={!isMobile}
          disabled={loading || aiProcessing}
          slotProps={{
            input: {
              endAdornment: (
                <InputAdornment position="end" sx={{ alignSelf: 'flex-start', mt: 1, mr: -0.5 }}>
                  <Tooltip
                    title={!isOnline ? 'Dictation needs service' : isListening ? 'Stop dictation' : 'Start dictation'}
                    enterTouchDelay={0}
                  >
                    {/* span wrapper lets the tooltip show even when the button is disabled */}
                    <span>
                      <IconButton
                        onClick={isListening ? stopListening : startListening}
                        size="small"
                        disabled={!isOnline}
                        aria-label={isListening ? 'Stop dictation' : 'Start dictation'}
                        sx={{
                          bgcolor: isListening ? '#e74c3c' : 'rgba(245, 200, 66, 0.2)',
                          color: isListening ? '#fff' : '#2d2d2d',
                          width: 40,
                          height: 40,
                          '&:hover': {
                            bgcolor: isListening ? '#c0392b' : 'rgba(245, 200, 66, 0.35)',
                          },
                          '&.Mui-disabled': {
                            bgcolor: 'rgba(0,0,0,0.04)',
                            color: 'rgba(0,0,0,0.26)',
                          },
                        }}
                      >
                        {isListening ? <MicOffIcon /> : <MicIcon />}
                      </IconButton>
                    </span>
                  </Tooltip>
                </InputAdornment>
              ),
            },
            htmlInput: {
              autoCapitalize: 'sentences',
              autoCorrect: 'on',
            },
          }}
        />
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mt: 1, flexWrap: 'wrap' }}>
          {isListening && (
            <Chip
              size="small"
              label="Listening…"
              sx={{
                bgcolor: 'rgba(231, 76, 60, 0.12)',
                color: '#c0392b',
                fontWeight: 600,
                '& .MuiChip-label': { px: 1 },
              }}
            />
          )}
          {!isListening && (
            <Typography variant="caption" color="text.secondary" sx={{ lineHeight: 1.2 }}>
              {isOnline
                ? 'Tip: tap the mic key on your keyboard to dictate hands-free.'
                : 'No service — type your notes; we\'ll save them on this device.'}
            </Typography>
          )}
          <Box sx={{ flex: 1 }} />
          {hasNotes && !aiProcessing && (
            <Button size="small" startIcon={<ClearIcon />} onClick={handleClear} disabled={loading}>
              Clear
            </Button>
          )}
        </Box>
      </Box>

      {voiceError && (
        <Alert severity="info" sx={{ py: 0.5 }}>
          {voiceError}. You can still type or use the mic on your phone keyboard.
        </Alert>
      )}

      {/* Step 2: extract with AI — only shown when online. When offline, the
          useEffect above auto-flips `hasExtracted` so the manual review form
          is visible right away (no broken-button confusion). */}
      {!hasExtracted && isOnline && (
        <Button
          variant="contained"
          size="large"
          fullWidth
          startIcon={aiProcessing ? <CircularProgress size={18} color="inherit" /> : <AIIcon />}
          onClick={handleProcess}
          disabled={!hasNotes || aiProcessing || loading}
          sx={{
            bgcolor: '#f5c842',
            color: '#2d2d2d',
            py: 1.5,
            fontWeight: 700,
            fontSize: '1rem',
            '&:hover': { bgcolor: '#e8b923' },
            '&.Mui-disabled': { bgcolor: 'rgba(0,0,0,0.08)' },
          }}
        >
          {aiProcessing ? 'Extracting…' : hasBusinessCardDraft ? 'Review card & notes' : 'Extract with AI'}
        </Button>
      )}

      {error && (
        <Alert severity="error" onClose={() => setError('')}>
          {error}
        </Alert>
      )}

      {businessCardMessage && !error && (
        <Alert severity="info" onClose={() => setBusinessCardMessage('')}>
          {businessCardMessage}
        </Alert>
      )}

      {success && <Alert severity="success">{successMessage}</Alert>}

      {/* Step 3: review extracted fields */}
      <Collapse in={hasExtracted} timeout={300} unmountOnExit>
        <Stack spacing={2.5} sx={{ pt: 1 }}>
          <Box>
            <Typography variant="overline" color="text.secondary" sx={{ display: 'block', mb: 0.5, fontWeight: 700 }}>
              {isOnline ? 'AI found' : 'Fill in the details'}
            </Typography>
            <Typography variant="caption" color="text.secondary">
              {isOnline
                ? 'Tap any field to edit, then save.'
                : "We'll save your visit on this device and finish syncing when you're back online."}
            </Typography>
          </Box>

          {/* Contact name */}
          <TextField
            label="Contact name"
            value={form.name}
            onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))}
            fullWidth
            disabled={loading}
            helperText="Optional. Leave blank for a lobby drop when you don't have a person's name yet."
            slotProps={{
              input: {
                startAdornment: (
                  <InputAdornment position="start">
                    <PersonIcon fontSize="small" color="action" />
                  </InputAdornment>
                ),
              },
              htmlInput: { autoCapitalize: 'words', autoComplete: 'name' },
            }}
          />

          {/* Business */}
          <Autocomplete
            multiple
            value={selectedBusinesses}
            options={businesses}
            getOptionLabel={(o) => o.name}
            isOptionEqualToValue={(option, value) => option.id === value.id}
            onChange={(_, value) => setSelectedBusinessIds(value.map((business) => business.id))}
            disabled={loading}
            renderInput={(params) => (
              <TextField
                {...params}
                label="Businesses"
                placeholder={selectedBusinesses.length ? '' : 'Search or pick businesses'}
                slotProps={{
                  input: {
                    ...params.InputProps,
                    startAdornment: (
                      <>
                        <InputAdornment position="start">
                          <BusinessIcon fontSize="small" color="action" />
                        </InputAdornment>
                        {params.InputProps.startAdornment}
                      </>
                    ),
                  },
                }}
              />
            )}
          />

          {!showNewBusiness ? (
            <Button
              size="small"
              startIcon={<BusinessIcon />}
              onClick={() => setShowNewBusiness(true)}
              disabled={loading}
              sx={{ alignSelf: 'flex-start' }}
            >
              + New business
            </Button>
          ) : (
            <Box
              sx={{
                p: 1.5,
                bgcolor: 'rgba(245, 200, 66, 0.08)',
                border: '1px solid rgba(245, 200, 66, 0.3)',
                borderRadius: 2,
                display: 'flex',
                flexDirection: 'column',
                gap: 1.5,
              }}
            >
              <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
                New business
              </Typography>
              <TextField
                size="small"
                label="Business name"
                value={newBusinessName}
                onChange={(e) => changeNewBusinessName(e.target.value)}
                autoFocus
                disabled={creatingBusiness}
                fullWidth
                slotProps={{ htmlInput: { autoCapitalize: 'words' } }}
              />
              <Stack direction="row" spacing={1} justifyContent="flex-end">
                <Button
                  size="small"
                  onClick={() => {
                    // Forget everything about the cancelled business, so the
                    // next new business doesn't inherit its address or link.
                    setShowNewBusiness(false);
                    setNewBusinessName('');
                    setNewBusinessAddress({ address: '', city: '', state: '', zipCode: '' });
                    setNewBusinessPlaceId(null);
                    newBusinessPlaceNameRef.current = null;
                  }}
                  disabled={creatingBusiness}
                >
                  Cancel
                </Button>
                <Button
                  size="small"
                  variant="contained"
                  onClick={handleCreateBusiness}
                  disabled={creatingBusiness || !newBusinessName.trim()}
                  startIcon={creatingBusiness ? <CircularProgress size={14} /> : undefined}
                >
                  {creatingBusiness ? 'Creating…' : 'Create'}
                </Button>
              </Stack>
            </Box>
          )}

          {/* Email + phone (two-column on wider screens) */}
          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
            <TextField
              label="Email"
              type="email"
              value={form.email}
              onChange={(e) => setForm((p) => ({ ...p, email: e.target.value }))}
              fullWidth
              disabled={loading}
              slotProps={{
                input: {
                  startAdornment: (
                    <InputAdornment position="start">
                      <EmailIcon fontSize="small" color="action" />
                    </InputAdornment>
                  ),
                },
                htmlInput: { inputMode: 'email', autoComplete: 'email', autoCapitalize: 'none', autoCorrect: 'off' },
              }}
            />
            <TextField
              label="Phone"
              type="tel"
              value={form.phone}
              onChange={(e) => setForm((p) => ({ ...p, phone: e.target.value }))}
              fullWidth
              disabled={loading}
              slotProps={{
                input: {
                  startAdornment: (
                    <InputAdornment position="start">
                      <PhoneIcon fontSize="small" color="action" />
                    </InputAdornment>
                  ),
                },
                htmlInput: { inputMode: 'tel', autoComplete: 'tel' },
              }}
            />
          </Stack>

          <ContactProfileFields value={profile} onChange={setProfile} disabled={loading} />

          {/* Reachout type chips */}
          <Box>
            <Typography variant="body2" sx={{ fontWeight: 600, mb: 1 }}>
              How did you reach them?
            </Typography>
            <ToggleButtonGroup
              value={form.reachoutType}
              exclusive
              onChange={(_, val) => val && setForm((p) => ({ ...p, reachoutType: val as ReachoutType }))}
              fullWidth
              size="small"
              sx={{
                '& .MuiToggleButton-root': {
                  py: 1,
                  textTransform: 'none',
                  fontWeight: 500,
                  borderColor: 'rgba(0,0,0,0.15)',
                  '&.Mui-selected': {
                    bgcolor: 'rgba(245, 200, 66, 0.25)',
                    borderColor: '#f5c842',
                    color: '#2d2d2d',
                    fontWeight: 700,
                    '&:hover': { bgcolor: 'rgba(245, 200, 66, 0.35)' },
                  },
                },
              }}
            >
              {REACHOUT_TYPES.map((t) => (
                <ToggleButton key={t.value} value={t.value} aria-label={t.label}>
                  <Stack direction="row" alignItems="center" spacing={0.5}>
                    {t.icon}
                    <span>{t.label}</span>
                  </Stack>
                </ToggleButton>
              ))}
            </ToggleButtonGroup>
          </Box>

          {/* Personal details */}
          <TextField
            label="Personal details"
            placeholder="Hobbies, family, interests"
            value={form.personalDetails}
            onChange={(e) => setForm((p) => ({ ...p, personalDetails: e.target.value }))}
            fullWidth
            disabled={loading}
            multiline
            maxRows={3}
            helperText="Fun facts to build rapport later"
          />

          {/* Reachout summary note (always editable) */}
          <TextField
            label="Visit summary"
            value={form.reachoutNote}
            onChange={(e) => setForm((p) => ({ ...p, reachoutNote: e.target.value }))}
            fullWidth
            disabled={loading}
            multiline
            minRows={2}
            maxRows={6}
            helperText="Saved to the contact's history"
          />

          {/* Donation toggle + steppers */}
          <Box>
            <FormControlLabel
              control={
                <Switch
                  checked={includeDonation}
                  onChange={(e) => {
                    setIncludeDonation(e.target.checked);
                    if (!e.target.checked) setDonationData(createEmptyDonation(products));
                  }}
                  disabled={loading}
                />
              }
              label={
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                  <CakeIcon fontSize="small" />
                  <Typography>Handed out bites</Typography>
                  {includeDonation && totalMouths > 0 && (
                    <Chip
                      size="small"
                      label={`${totalMouths} bites`}
                      sx={{ bgcolor: '#f5c842', color: '#2d2d2d', fontWeight: 700, ml: 1 }}
                    />
                  )}
                </Box>
              }
            />
            <Collapse in={includeDonation}>
              <Box sx={{ mt: 1 }}>
                <DonationProductFields
                  products={products}
                  donationData={donationData}
                  onChange={setDonationData}
                />
                <TextField
                  label="Notes (optional)"
                  size="small"
                  fullWidth
                  multiline
                  maxRows={3}
                  value={donationData.cakesDonatedNotes || ''}
                  onChange={(e) => setDonationData((prev) => ({ ...prev, cakesDonatedNotes: e.target.value }))}
                  placeholder="e.g. dropped sample tray at front desk"
                  sx={{ mt: 2 }}
                  disabled={loading}
                />
                <FormControlLabel
                  sx={{ mt: 1, alignItems: 'flex-start' }}
                  control={
                    <Switch
                      checked={form.followUpChoice === 'none'}
                      onChange={(e) => {
                        if (e.target.checked) {
                          setNoFollowUpPromptOpen(true);
                          return;
                        }
                        setForm((prev) => ({ ...prev, followUpChoice: 'unset', followUpDate: '' }));
                        setDonationData((prev) => ({ ...prev, noFollowUp: false }));
                      }}
                      disabled={loading}
                    />
                  }
                  label={
                    <Box>
                      <Typography>No follow-up needed</Typography>
                      <Typography variant="caption" color="text.secondary">
                        You'll be asked to confirm. This contact will not land on the planning tab.
                      </Typography>
                    </Box>
                  }
                />
              </Box>
            </Collapse>
          </Box>

          {(() => {
            const followUpReady = form.followUpChoice === 'none' || (form.followUpChoice === 'date' && !!form.followUpDate);
            const chooseDate = (days: number) => {
              setForm((prev) => ({ ...prev, followUpChoice: 'date', followUpDate: formatInputDate(days) }));
              setDonationData((prev) => ({ ...prev, noFollowUp: false }));
            };
            return (
              <Box
                sx={{
                  p: 1.5,
                  borderRadius: 1,
                  border: '1px solid',
                  borderColor: followUpReady ? 'divider' : '#f5c842',
                  bgcolor: followUpReady ? 'transparent' : 'rgba(245, 200, 66, 0.12)',
                }}
              >
                <Typography variant="body2" sx={{ fontWeight: 700, mb: 0.5 }}>
                  Follow-up date
                </Typography>
                <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 1.5 }}>
                  Pick any day on the calendar. Shortcuts are below. This is what puts them on the planning tab.
                </Typography>
                <TextField
                  type="date"
                  label="Follow-up date"
                  size="small"
                  fullWidth
                  value={form.followUpChoice === 'date' ? form.followUpDate : ''}
                  onChange={(e) => {
                    const value = e.target.value;
                    setForm((prev) => ({
                      ...prev,
                      followUpChoice: value ? 'date' : 'unset',
                      followUpDate: value,
                    }));
                    if (value) setDonationData((prev) => ({ ...prev, noFollowUp: false }));
                  }}
                  InputLabelProps={{ shrink: true }}
                  inputProps={{ min: formatInputDate(0) }}
                  disabled={loading}
                  sx={{ mb: 1.5 }}
                />
                <Stack direction="row" spacing={1} sx={{ flexWrap: 'wrap', rowGap: 1, mb: 1.5 }}>
                  {FOLLOW_UP_PRESETS.map((preset) => {
                    const active = form.followUpChoice === 'date' && form.followUpDate === formatInputDate(preset.days);
                    const suggested = !active && suggestedDays === preset.days;
                    return (
                      <Chip
                        key={preset.days}
                        label={suggested ? `${preset.label} suggested` : preset.label}
                        clickable
                        onClick={() => chooseDate(preset.days)}
                        variant={active ? 'filled' : 'outlined'}
                        sx={{
                          bgcolor: active ? '#f5c842' : 'transparent',
                          color: '#2d2d2d',
                          fontWeight: active ? 700 : 500,
                          borderColor: active || suggested ? '#f5c842' : 'rgba(0,0,0,0.2)',
                          '&:hover': { bgcolor: active ? '#e8b923' : 'rgba(245, 200, 66, 0.12)' },
                        }}
                      />
                    );
                  })}
                </Stack>
                <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mt: 1, gap: 1 }}>
                  <Button
                    size="small"
                    color="inherit"
                    onClick={() => setNoFollowUpPromptOpen(true)}
                    disabled={loading}
                    sx={{ textTransform: 'none', color: 'text.secondary' }}
                  >
                    No follow-up
                  </Button>
                  {form.followUpChoice === 'none' && (
                    <Typography variant="caption" color="warning.main">
                      Not going on the planning tab.
                    </Typography>
                  )}
                </Box>
                <Button
                  variant="contained"
                  size="large"
                  fullWidth
                  onClick={() => handleSubmit()}
                  disabled={loading || aiProcessing || !followUpReady}
                  startIcon={loading ? <CircularProgress size={18} color="inherit" /> : <SaveIcon />}
                  sx={{
                    bgcolor: '#f5c842',
                    color: '#2d2d2d',
                    py: 1.5,
                    fontWeight: 700,
                    fontSize: '1rem',
                    '&:hover': { bgcolor: '#e8b923' },
                    '&.Mui-disabled': { bgcolor: 'rgba(0,0,0,0.08)' },
                    mt: 1.5,
                  }}
                >
                  {loading ? 'Saving…' : followUpReady ? 'Save visit' : 'Choose a follow-up date'}
                </Button>
              </Box>
            );
          })()}
        </Stack>
      </Collapse>

      <Dialog open={noFollowUpPromptOpen} onClose={() => setNoFollowUpPromptOpen(false)} maxWidth="xs" fullWidth>
        <DialogTitle>Leave this off the planning tab?</DialogTitle>
        <DialogContent>
          <Typography variant="body2" color="text.secondary">
            Without a follow-up date, this contact will not show up when you plan the day. Pick a date if you still want to see them.
          </Typography>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2, flexDirection: 'column', alignItems: 'stretch', gap: 1 }}>
          <Button
            variant="contained"
            onClick={() => setNoFollowUpPromptOpen(false)}
            sx={{ bgcolor: '#f5c842', color: '#2d2d2d', fontWeight: 700, '&:hover': { bgcolor: '#e8b923' } }}
          >
            Pick a date
          </Button>
          <Button
            color="inherit"
            onClick={() => {
              setForm((prev) => ({ ...prev, followUpChoice: 'none', followUpDate: '' }));
              setDonationData((prev) => ({ ...prev, noFollowUp: true, followedUp: false }));
              setNoFollowUpPromptOpen(false);
            }}
          >
            Continue without a follow-up
          </Button>
        </DialogActions>
      </Dialog>

      <PlaceMatchPicker
        open={showPlacePicker}
        businessName={newBusinessName}
        businessAddress={newBusinessAddress.address}
        businessCity={newBusinessAddress.city}
        businessState={newBusinessAddress.state}
        businessZipCode={newBusinessAddress.zipCode}
        onSelect={(place: PlaceResult) => {
          // A second tap while the dialog fades out must not create the business twice.
          if (loading || creatingBusiness) return;
          if (!saveAfterPick) return finishCreateBusiness(place);
          setSaveAfterPick(false);
          setShowPlacePicker(false);
          return handleSubmit({ place });
        }}
        onSkip={() => {
          if (loading || creatingBusiness) return;
          if (!saveAfterPick) return finishCreateBusiness();
          setSaveAfterPick(false);
          setShowPlacePicker(false);
          return handleSubmit({ skipLookup: true });
        }}
        onClose={() => {
          setShowPlacePicker(false);
          setSaveAfterPick(false);
        }}
      />
    </Box>
  );
}
