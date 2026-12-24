import { useState, useEffect, useMemo, useRef, lazy, Suspense } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { api } from '../api/client';
import { usePermissions } from '../contexts/PermissionContext';
import { useDonation } from '../contexts/DonationContext';
import { useOffline } from '../contexts/OfflineContext';
import { ContactForm } from '../components/ContactForm';
import { ImportCustomersDialog } from '../components/ImportCustomersDialog';
import { MoveToStoreDialog, type MovableBusiness } from '../components/MoveToStoreDialog';
import { useMoveTargets } from '../hooks/useMoveTargets';
import { connectionValue, lastVisit, visitorNames } from '../utils/connectionLabel';
import { PhoneLink } from '../components/PhoneLink';
import { knownOrganizationTypes, corporateAccountFromBusiness, corporateAccountPayload, type CorporateAccountFields } from '../utils/organizationTypes';
import { CorporateAccountEditor } from '../components/ContactProfileFields';
import { AddressPicker } from '../components/AddressPicker';
import { FollowUpCadencesFields } from '../components/FollowUpCadencesFields';
import { draftsChanged, toDrafts, toPayload, type FollowUpCadenceDraft } from '../utils/followUpCadence';
import { useStorePeople } from '../hooks/useStorePeople';

// Heavy modals — pulled in on demand to keep the contacts list snappy on
// first paint, especially on slow LTE.
const EditContactModal = lazy(() =>
  import('../components/EditContactModal').then((m) => ({ default: m.EditContactModal }))
);
const ContactActionsSheet = lazy(() =>
  import('../components/ContactActionsSheet').then((m) => ({ default: m.ContactActionsSheet }))
);
const GenerateEmailDialog = lazy(() =>
  import('../components/GenerateEmailDialog').then((m) => ({ default: m.GenerateEmailDialog }))
);
import { PullToRefreshIndicator } from '../components/PullToRefreshIndicator';
import { usePullToRefresh } from '../hooks/usePullToRefresh';
import { useInfiniteScroll } from '../hooks/useInfiniteScroll';
import { ContactsListSkeleton } from '../components/ContactsListSkeleton';
import { haptics } from '../utils/haptics';
import { useTheme } from '@mui/material/styles';
import { useMediaQuery } from '@mui/material';
import { extractContactInfo, generateFollowUpSuggestion } from '../utils/openai';
import { useVoiceInput } from '../hooks/useVoiceInput';
import { Business, Contact, FollowUpSuggestion, Reachout, DonationData, SLUG_TO_FIELD } from '../types';
import { calculateMouths, createEmptyDonation } from '../utils/donationCalculations';
import { useCampaign } from '../contexts/CampaignContext';
import { DonationProductFields } from '../components/DonationProductFields';
import { OnlineOnlyNotice } from '../components/OnlineOnlyNotice';
import {
  Box,
  Typography,
  TextField,
  Button,
  Card,
  CardContent,
  CardActions,
  Chip,
  Grid,
  Paper,
  InputAdornment,
  Collapse,
  CircularProgress,
  Alert,
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  IconButton,
  MenuItem,
  FormControlLabel,
  Switch,
  Checkbox,
  Divider,
  Snackbar,
  Tooltip,
  Tabs,
  Tab,
  Autocomplete,
  Popover,
  Badge,
  Stack,
  Menu,
  ListItemIcon,
} from '@mui/material';
import {
  Search as SearchIcon,
  Add as AddIcon,
  Close as CloseIcon,
  Email as EmailIcon,
  Phone as PhoneIcon,
  Business as BusinessIcon,
  CalendarMonth as CalendarIcon,
  Person as PersonIcon,
  AddComment as AddCommentIcon,
  ContentCopy as ContentCopyIcon,
  Refresh as RefreshIcon,
  Mic as MicIcon,
  MicOff as MicOffIcon,
  AutoAwesome as AIIcon,
  Cake as CakeIcon,
  UploadFile as UploadIcon,
  EventAvailable as EventAvailableIcon,
  Check as CheckIcon,
  MoreVert as MoreVertIcon,
  CallMerge as MergeIcon,
  Storefront as StoreMoveIcon,
  SwapVert as SwapIcon,
  Edit as EditIcon,
  Delete as DeleteIcon,
} from '@mui/icons-material';

function contactBusinessIds(contact: Contact): string[] {
  const ids = contact.businessIds?.length ? contact.businessIds : [contact.businessId];
  return [...new Set(ids.filter(Boolean))];
}

const NEW_CONTACT_MS = 2 * 24 * 60 * 60 * 1000;
/** Cards drawn per page in the Contacts and Businesses lists; more load as you scroll. */
const LIST_PAGE_SIZE = 50;

function contactStatusLabel(contact: Contact): string | null {
  const status = contact.status || 'new';
  if (status !== 'new') return status;
  const created = contact.createdAt instanceof Date ? contact.createdAt : new Date(contact.createdAt);
  if (Number.isNaN(created.getTime())) return null;
  return Date.now() - created.getTime() < NEW_CONTACT_MS ? 'new' : null;
}

export function Dashboard() {
  const { userId } = useAuth();
  const { permissions, canEdit, loading: permissionsLoading } = usePermissions();
  const { triggerRefresh, setLastDonationMouths, dataVersion, bumpDataVersion } = useDonation();
  const { syncedCount, isOnline } = useOffline();
  const { products } = useCampaign();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const businessFilter = searchParams.get('business');
  const openNewContact = searchParams.get('new') === '1';
  const contactFilter = searchParams.get('contact');
  const openedContactRef = useRef<string | null>(null);
  
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [filteredContacts, setFilteredContacts] = useState<Contact[]>([]);
  const [businesses, setBusinesses] = useState<Map<string, string>>(new Map());
  const [businessRecords, setBusinessRecords] = useState<Business[]>([]);
  const [pageTab, setPageTab] = useState<'contacts' | 'businesses'>(searchParams.get('tab') === 'businesses' ? 'businesses' : 'contacts');
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(openNewContact && !!businessFilter);
  const [importOpen, setImportOpen] = useState(false);
  const [importNotice, setImportNotice] = useState('');
  const [businessMenu, setBusinessMenu] = useState<{ anchor: HTMLElement; business: Business } | null>(null);
  const [corporateOnly, setCorporateOnly] = useState(false);
  const [corporateBusiness, setCorporateBusiness] = useState<Business | null>(null);
  const [corporateDraft, setCorporateDraft] = useState<CorporateAccountFields>(corporateAccountFromBusiness(null));
  const [corporateSaving, setCorporateSaving] = useState(false);
  const [editingBusiness, setEditingBusiness] = useState<Business | null>(null);
  const [businessForm, setBusinessForm] = useState({ name: '', address: '', city: '', state: '', zipCode: '' });
  const [businessEditError, setBusinessEditError] = useState('');
  const [businessSaving, setBusinessSaving] = useState(false);
  const [deletingBusiness, setDeletingBusiness] = useState<Business | null>(null);
  const [businessDeleting, setBusinessDeleting] = useState(false);
  const [businessDeleteError, setBusinessDeleteError] = useState('');
  const [keepBusiness, setKeepBusiness] = useState<Business | null>(null);
  const [foldBusiness, setFoldBusiness] = useState<Business | null>(null);
  const [mergeBusy, setMergeBusy] = useState(false);
  const [mergeError, setMergeError] = useState('');
  // Business ticked when "Move to another store" opens (null = closed).
  const [moveStart, setMoveStart] = useState<string | null>(null);
  const moveTargets = useMoveTargets(permissions.currentStoreId);
  const [editingContact, setEditingContact] = useState<Contact | null>(null);
  const [followUpSuggestions, setFollowUpSuggestions] = useState<FollowUpSuggestion[]>([]);
  const [followUpDialogOpen, setFollowUpDialogOpen] = useState(false);
  const [followUpDialogContact, setFollowUpDialogContact] = useState<Contact | null>(null);
  const [followUpLoading, setFollowUpLoading] = useState(false);
  const [followUpError, setFollowUpError] = useState('');
  const [copyToastOpen, setCopyToastOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [showNoDonationsOnly, setShowNoDonationsOnly] = useState(false);
  const [contactSort, setContactSort] = useState('newest');
  const [businessSort, setBusinessSort] = useState('name');
  const [marketerFilter, setMarketerFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [followUpFilter, setFollowUpFilter] = useState('');
  const [infoFilter, setInfoFilter] = useState('');
  const [cityFilter, setCityFilter] = useState('');
  const [visitFilter, setVisitFilter] = useState('');
  const [orgTypeFilter, setOrgTypeFilter] = useState('');
  const [modifiedFrom, setModifiedFrom] = useState('');
  const [modifiedTo, setModifiedTo] = useState('');
  const [filterAnchor, setFilterAnchor] = useState<HTMLElement | null>(null);
  const [customFollowUpDate, setCustomFollowUpDate] = useState('');
  
  // Quick reachout dialog
  const [quickReachoutContact, setQuickReachoutContact] = useState<Contact | null>(null);
  const [actionSheetContact, setActionSheetContact] = useState<Contact | null>(null);
  const [emailDialogContact, setEmailDialogContact] = useState<Contact | null>(null);
  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down('sm'));
  const pullState = usePullToRefresh({
    onRefresh: () => loadData(),
    enabled: isMobile,
  });
  const [quickReachoutData, setQuickReachoutData] = useState({ note: '', type: 'call' as 'call' | 'email' | 'meeting' | 'text' | 'other' });
  const [quickReachoutLoading, setQuickReachoutLoading] = useState(false);
  const [quickReachoutError, setQuickReachoutError] = useState('');
  const [aiProcessing, setAiProcessing] = useState(false);
  // Holds the marketer's original dictation/typing if they later tap "Clean
  // up with AI" — keeps the pre-AI version for the audit trail (rawNotes
  // column) without exposing it as a second textarea in the UI.
  const preAiTextRef = useRef<string | null>(null);
  // Snapshot of what was typed BEFORE the mic was tapped, so dictated speech
  // appends to existing notes instead of replacing them.
  const typedPrefixRef = useRef<string>('');
  
  // Donation fields for quick reachout
  const [includeDonation, setIncludeDonation] = useState(false);
  const [donationData, setDonationData] = useState<DonationData>(createEmptyDonation(products));
  
  const { transcript, interimTranscript, isListening, startListening, stopListening, clearTranscript, error: voiceError } = useVoiceInput();

  useEffect(() => {
    // Don't redirect if permissions are still loading
    if (permissionsLoading) return;
    
    // Everyone (including global admins) must have a store selected
    if (!permissions.currentStoreId && permissions.storePermissions.length > 0) {
      // User has permissions but no store selected - redirect to picker
      navigate('/select-store');
      return;
    }
    
    // Only load data if we have a store selected
    if (permissions.currentStoreId) {
      loadData();
    }
    // dataVersion fires after a save from elsewhere (the global QuickAdd
    // sheet, the action bottom sheet, etc.) so the list immediately re-fetches.
    // syncedCount fires after the offline queue drains a queued write to the
    // server — without this, contacts created offline would stay invisible
    // until pull-to-refresh.
  }, [permissions.currentStoreId, permissions.storePermissions.length, permissionsLoading, navigate, dataVersion, syncedCount]);

  useEffect(() => {
    let filtered = contacts;
    
    if (businessFilter) {
      filtered = filtered.filter(c => contactBusinessIds(c).includes(businessFilter));
    }

    if (showNoDonationsOnly) {
      filtered = filtered.filter(c => !c.reachouts.some(r => !!r.donation));
    }

    if (marketerFilter) {
      // Who actually made the visits, not who created the contact record.
      filtered = filtered.filter(c => visitorNames(c.reachouts).includes(marketerFilter));
    }

    if (statusFilter) {
      filtered = filtered.filter(c => statusFilter === 'new'
        ? contactStatusLabel(c) === 'new'
        : (c.status || 'new') === statusFilter);
    }

    if (followUpFilter) {
      const startOfToday = new Date();
      startOfToday.setHours(0, 0, 0, 0);
      filtered = filtered.filter(c => {
        const followUp = c.suggestedFollowUpDate ? new Date(c.suggestedFollowUpDate) : null;
        if (followUpFilter === 'none') return !followUp;
        if (!followUp || Number.isNaN(followUp.getTime())) return false;
        if (followUpFilter === 'overdue') return followUp < startOfToday;
        return followUp >= startOfToday;
      });
    }

    if (infoFilter) {
      filtered = filtered.filter(c => {
        const hasPhone = !!c.phone?.trim();
        const hasEmail = !!c.email?.trim();
        if (infoFilter === 'has-phone') return hasPhone;
        if (infoFilter === 'missing-phone') return !hasPhone;
        if (infoFilter === 'has-email') return hasEmail;
        return !hasEmail;
      });
    }

    if (cityFilter) {
      const city = cityFilter.toLowerCase();
      filtered = filtered.filter(c => contactBusinessIds(c).some((id) => {
        const business = businessRecords.find((item) => item.id === id);
        return (business?.city || '').toLowerCase() === city;
      }));
    }

    if (visitFilter) {
      const now = Date.now();
      filtered = filtered.filter(c => {
        const visited = c.lastReachoutDate ? new Date(c.lastReachoutDate).getTime() : 0;
        if (visitFilter === 'never') return !visited;
        if (!visited) return false;
        if (visitFilter === 'week') return now - visited <= 7 * 24 * 60 * 60 * 1000;
        return now - visited > 30 * 24 * 60 * 60 * 1000;
      });
    }
    
    if (searchTerm.trim()) {
      const term = searchTerm.toLowerCase();
      filtered = filtered.filter(c => {
        const name = `${c.firstName || ''} ${c.lastName || ''}`.toLowerCase();
        const businessText = contactBusinessIds(c).map((id) => {
          const business = businessRecords.find((item) => item.id === id);
          return business
            ? `${business.name} ${business.address || ''} ${business.city || ''} ${business.state || ''} ${business.zipCode || ''}`
            : (businesses.get(id) || '');
        }).join(' ').toLowerCase();
        const notes = (c.reachouts || []).map((reachout) => `${reachout.note || ''} ${reachout.rawNotes || ''}`).join(' ').toLowerCase();
        return (
          name.includes(term) ||
          (c.email?.toLowerCase() || '').includes(term) ||
          (c.phone?.toLowerCase() || '').includes(term) ||
          businessText.includes(term) ||
          notes.includes(term) ||
          (c.personalDetails?.toLowerCase() || '').includes(term) ||
          (c.organizationType?.toLowerCase() || '').includes(term)
        );
      });
    }

    if (orgTypeFilter) {
      filtered = filtered.filter(c => (c.organizationType || '') === orgTypeFilter);
    }

    if (modifiedFrom || modifiedTo) {
      filtered = filtered.filter(c => {
        const modified = c.updatedAt || c.lastReachoutDate || c.createdAt;
        const when = modified instanceof Date ? modified : new Date(modified);
        if (Number.isNaN(when.getTime())) return false;
        if (modifiedFrom && when < new Date(`${modifiedFrom}T00:00:00`)) return false;
        if (modifiedTo && when > new Date(`${modifiedTo}T23:59:59`)) return false;
        return true;
      });
    }
    
    const byTime = (value?: Date | string | null) => {
      if (!value) return 0;
      const date = value instanceof Date ? value : new Date(value);
      return Number.isNaN(date.getTime()) ? 0 : date.getTime();
    };
    filtered.sort((a, b) => {
      if (contactSort === 'oldest') return byTime(a.createdAt) - byTime(b.createdAt);
      if (contactSort === 'last-visit') return byTime(b.lastReachoutDate) - byTime(a.lastReachoutDate);
      if (contactSort === 'name') {
        const aName = `${a.firstName || ''} ${a.lastName || ''}`.trim();
        const bName = `${b.firstName || ''} ${b.lastName || ''}`.trim();
        return aName.localeCompare(bName);
      }
      if (contactSort === 'marketer') {
        return (lastVisit(a.reachouts)?.createdByName || '').localeCompare(lastVisit(b.reachouts)?.createdByName || '');
      }
      if (contactSort === 'updated') {
        return byTime(b.updatedAt || b.lastReachoutDate || b.createdAt) - byTime(a.updatedAt || a.lastReachoutDate || a.createdAt);
      }
      return byTime(b.createdAt) - byTime(a.createdAt);
    });

    setFilteredContacts(filtered);
  }, [businessFilter, contacts, searchTerm, businesses, businessRecords, showNoDonationsOnly, marketerFilter, contactSort, statusFilter, followUpFilter, infoFilter, cityFilter, visitFilter, orgTypeFilter, modifiedFrom, modifiedTo]);

  useEffect(() => {
    if (!contactFilter || contacts.length === 0) return;
    if (openedContactRef.current === contactFilter) return;
    const match = contacts.find((c) => c.id === contactFilter);
    if (!match) return;
    openedContactRef.current = contactFilter;
    if (isMobile) {
      setActionSheetContact(match);
    } else {
      setEditingContact(match);
    }
  }, [contactFilter, contacts, isMobile]);

  // When the user taps Record, snapshot whatever they had already typed so
  // the dictated transcript appends to it instead of clobbering it.
  useEffect(() => {
    if (isListening) {
      typedPrefixRef.current = quickReachoutData.note;
    }
    // Intentionally only depend on isListening — we don't want to re-snapshot
    // every keystroke while the mic is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isListening]);

  useEffect(() => {
    if (!quickReachoutContact) return;
    if (!transcript && !interimTranscript) return;
    const spoken = interimTranscript ? `${transcript} ${interimTranscript}` : transcript;
    const prefix = typedPrefixRef.current;
    const merged = prefix
      ? `${prefix.trimEnd()}${prefix.trim() ? ' ' : ''}${spoken}`
      : spoken;
    setQuickReachoutData(prev => ({ ...prev, note: merged }));
  }, [transcript, interimTranscript, quickReachoutContact]);

  // If the user loses signal mid-dictation, kill the mic immediately. Web
  // Speech recognition silently goes deaf without a connection on most
  // browsers and would otherwise look like it's still listening.
  useEffect(() => {
    if (!isOnline && isListening) stopListening();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOnline]);

  const loadData = async () => {
    try {
      // Everyone (including global admins) must have a store selected
      if (!permissions.currentStoreId) {
        setContacts([]);
        setBusinesses(new Map());
        setBusinessRecords([]);
        setLoading(false);
        return;
      }

      const businessList = await api.get<Business[]>(`/businesses?storeId=${permissions.currentStoreId}`);
      const businessMap = new Map<string, string>();
      businessList.forEach((b) => businessMap.set(b.id, b.name));
      setBusinesses(businessMap);
      setBusinessRecords(businessList);

      const contactsData = await api.get<Contact[]>(`/contacts?storeId=${permissions.currentStoreId}`);
      contactsData.forEach((c) => {
        if (c.reachouts) {
          c.reachouts = c.reachouts.map((r) => ({
            ...r,
            date: r.date instanceof Date ? r.date : new Date(r.date),
          }));
        }
        if (c.createdAt && !(c.createdAt instanceof Date)) c.createdAt = new Date(c.createdAt);
        if (c.lastReachoutDate && !(c.lastReachoutDate instanceof Date)) c.lastReachoutDate = new Date(c.lastReachoutDate);
        if (c.suggestedFollowUpDate && !(c.suggestedFollowUpDate instanceof Date)) c.suggestedFollowUpDate = new Date(c.suggestedFollowUpDate);
        if (c.updatedAt && !(c.updatedAt instanceof Date)) c.updatedAt = new Date(c.updatedAt);
      });
      contactsData.sort((a, b) => {
        const aDate = a.lastReachoutDate || a.createdAt;
        const bDate = b.lastReachoutDate || b.createdAt;
        return (bDate?.getTime() ?? 0) - (aDate?.getTime() ?? 0);
      });
      setContacts(contactsData);
    } catch (error) {
      console.error('Error loading data:', error);
      // On error, don't show any data to prevent leaking data
      setContacts([]);
      setBusinesses(new Map());
      setBusinessRecords([]);
    } finally {
      setLoading(false);
    }
  };

  // Each business's contacts, built once per load instead of scanning every
  // contact for every business (slow on big accounts).
  const contactsByBusiness = useMemo(() => {
    const byBusiness = new Map<string, Contact[]>();
    for (const contact of contacts) {
      for (const id of contactBusinessIds(contact)) {
        const list = byBusiness.get(id);
        if (list) list.push(contact);
        else byBusiness.set(id, [contact]);
      }
    }
    return byBusiness;
  }, [contacts]);

  // Businesses that can be moved to another store, with the contacts that go
  // with each (the ones whose main business it is).
  const movableBusinesses = useMemo<MovableBusiness[]>(() => {
    if (moveStart === null) return [];
    const mainCount = new Map<string, number>();
    for (const contact of contacts) mainCount.set(contact.businessId, (mainCount.get(contact.businessId) ?? 0) + 1);
    return businessRecords
      .filter((b) => b.storeId === permissions.currentStoreId)
      .map((b) => ({ id: b.id, name: b.name, contactCount: mainCount.get(b.id) ?? 0 }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [moveStart, contacts, businessRecords, permissions.currentStoreId]);

  const filteredBusinesses = useMemo(() => {
    const term = searchTerm.trim().toLowerCase();
    return businessRecords
      .filter((business) => {
        if (corporateOnly && !business.isCorporateAccount) return false;
        if (!term) return true;
        const people = (contactsByBusiness.get(business.id) ?? [])
          .flatMap((contact) => [contact.firstName, contact.lastName, contact.email, contact.phone]);
        const haystack = [business.name, business.address, business.city, business.state, business.zipCode, ...people]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return haystack.includes(term);
      })
      .sort((a, b) => {
        if (businessSort === 'newest') {
          const aTime = new Date(a.createdAt).getTime() || 0;
          const bTime = new Date(b.createdAt).getTime() || 0;
          return bTime - aTime;
        }
        if (businessSort === 'contacts') {
          const count = (business: Business) => contactsByBusiness.get(business.id)?.length ?? 0;
          return count(b) - count(a);
        }
        return a.name.localeCompare(b.name);
      });
  }, [businessRecords, contactsByBusiness, searchTerm, businessSort, corporateOnly]);

  // Big accounts have hundreds of cards; drawing them all at once is what
  // makes the tab slow on phones. Show a page at a time and add the next
  // page when the bottom of the list scrolls into view.
  const [contactLimit, setContactLimit] = useState(LIST_PAGE_SIZE);
  const [businessLimit, setBusinessLimit] = useState(LIST_PAGE_SIZE);
  // A new search, filter, sort, store, or tab starts back at the first page.
  // (A contact being edited does not, so the list doesn't jump.)
  useEffect(() => {
    setContactLimit(LIST_PAGE_SIZE);
  }, [businessFilter, searchTerm, showNoDonationsOnly, marketerFilter, contactSort, statusFilter, followUpFilter, infoFilter, cityFilter, visitFilter, orgTypeFilter, modifiedFrom, modifiedTo, pageTab, permissions.currentStoreId]);
  useEffect(() => {
    setBusinessLimit(LIST_PAGE_SIZE);
  }, [searchTerm, businessSort, corporateOnly, pageTab, permissions.currentStoreId]);
  const visibleContacts = useMemo(() => filteredContacts.slice(0, contactLimit), [filteredContacts, contactLimit]);
  const visibleBusinesses = useMemo(() => filteredBusinesses.slice(0, businessLimit), [filteredBusinesses, businessLimit]);
  const { sentinelRef: contactSentinelRef } = useInfiniteScroll({
    onLoadMore: () => setContactLimit((limit) => limit + LIST_PAGE_SIZE),
    hasMore: pageTab === 'contacts' && contactLimit < filteredContacts.length,
    rootMargin: '600px',
  });
  const { sentinelRef: businessSentinelRef } = useInfiniteScroll({
    onLoadMore: () => setBusinessLimit((limit) => limit + LIST_PAGE_SIZE),
    hasMore: pageTab === 'businesses' && businessLimit < filteredBusinesses.length,
    rootMargin: '600px',
  });

  const marketers = useMemo(() => {
    const names = new Set<string>();
    contacts.forEach((contact) => {
      visitorNames(contact.reachouts).forEach((name) => names.add(name));
    });
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [contacts]);

  const organizationTypes = useMemo(() => {
    const extras = contacts
      .map((contact) => contact.organizationType?.trim())
      .filter((type): type is string => !!type);
    return [...new Set([...knownOrganizationTypes(), ...extras])].sort((a, b) => a.localeCompare(b));
  }, [contacts]);

  const cities = useMemo(() => {
    const names = new Set<string>();
    businessRecords.forEach((business) => {
      if (business.city) names.add(business.city);
    });
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [businessRecords]);

  const extraFilterCount = [
    showNoDonationsOnly,
    statusFilter,
    followUpFilter,
    infoFilter,
    cityFilter,
    visitFilter,
    orgTypeFilter,
    modifiedFrom,
    modifiedTo,
  ].filter(Boolean).length;

  const clearExtraFilters = () => {
    setShowNoDonationsOnly(false);
    setStatusFilter('');
    setFollowUpFilter('');
    setInfoFilter('');
    setCityFilter('');
    setVisitFilter('');
    setOrgTypeFilter('');
    setModifiedFrom('');
    setModifiedTo('');
  };

  const handleContactClick = (contact: Contact) => {
    if (isMobile) {
      // On mobile, surface the high-frequency actions (call/text/email) first
      setActionSheetContact(contact);
    } else {
      setEditingContact(contact);
    }
  };

  const handleOpenFollowUpDialog = (contact: Contact) => {
    setFollowUpDialogContact(contact);
    setFollowUpDialogOpen(true);
    
    // Use stored follow-up suggestions from the contact (generated when contact was created/reachout was added)
    const suggestions: FollowUpSuggestion[] = [];
    
    if (contact.suggestedFollowUpDate && contact.suggestedFollowUpNote) {
      suggestions.push({
        suggestedDate: contact.suggestedFollowUpDate,
        message: contact.suggestedFollowUpNote,
        type: contact.suggestedFollowUpMethod || 'email',
        priority: contact.suggestedFollowUpPriority || 'medium',
        contactId: contact.id,
        contactName: `${contact.firstName || ''} ${contact.lastName || ''}`.trim() || contact.email || 'Contact'
      });
    }
    
    setFollowUpSuggestions(suggestions);
    const existing = contact.suggestedFollowUpDate
      ? new Date(contact.suggestedFollowUpDate)
      : null;
    if (existing && !Number.isNaN(existing.getTime())) {
      const month = String(existing.getMonth() + 1).padStart(2, '0');
      const day = String(existing.getDate()).padStart(2, '0');
      setCustomFollowUpDate(`${existing.getFullYear()}-${month}-${day}`);
    } else {
      setCustomFollowUpDate('');
    }
  };

  const handleCloseFollowUpDialog = () => {
    setFollowUpDialogOpen(false);
    setFollowUpDialogContact(null);
    setFollowUpSuggestions([]);
    setFollowUpLoading(false);
    setFollowUpError('');
    setAddedToCalendar(false);
    setCustomFollowUpDate('');
  };

  const handleRegenerateFollowUp = async () => {
    if (!followUpDialogContact) return;

    setFollowUpLoading(true);
    setFollowUpError('');
    setAddedToCalendar(false);
    try {
      const aiSuggestion = await generateFollowUpSuggestion({
        firstName: followUpDialogContact.firstName || undefined,
        lastName: followUpDialogContact.lastName || undefined,
        reachouts: followUpDialogContact.reachouts.map(r => ({
          date: r.date instanceof Date ? r.date : new Date(r.date),
          note: r.note || '',
          type: r.type || 'other',
          donation: r.donation
        })),
        personalDetails: followUpDialogContact.personalDetails || undefined,
        status: followUpDialogContact.status || undefined,
        email: followUpDialogContact.email || undefined,
        phone: followUpDialogContact.phone || undefined,
      });

      // A bare YYYY-MM-DD is read as UTC, which is the day before in the US.
      const normalizedDate = new Date(`${aiSuggestion.suggestedDate}T00:00:00`);

      await api.queuePatch(`/contacts/${followUpDialogContact.id}`, {
        suggestedFollowUpDate: normalizedDate,
        suggestedFollowUpMethod: aiSuggestion.suggestedMethod || null,
        suggestedFollowUpNote: aiSuggestion.message || null,
        suggestedFollowUpPriority: aiSuggestion.priority || null,
      }, { label: 'Save follow-up suggestion' });

      // Update local contact state
      const updatedContact = {
        ...followUpDialogContact,
        suggestedFollowUpDate: normalizedDate,
        suggestedFollowUpMethod: aiSuggestion.suggestedMethod || null,
        suggestedFollowUpNote: aiSuggestion.message || null,
        suggestedFollowUpPriority: aiSuggestion.priority || null,
      };
      setFollowUpDialogContact(updatedContact);

      // Update suggestions in dialog
      const suggestions: FollowUpSuggestion[] = [{
        suggestedDate: normalizedDate,
        message: aiSuggestion.message,
        type: aiSuggestion.suggestedMethod || 'email',
        priority: aiSuggestion.priority || 'medium',
        contactId: updatedContact.id,
        contactName: `${updatedContact.firstName || ''} ${updatedContact.lastName || ''}`.trim() || updatedContact.email || 'Contact'
      }];
      setFollowUpSuggestions(suggestions);

      // Update the contact in the main contacts list
      setContacts(prev => prev.map(c => 
        c.id === updatedContact.id ? updatedContact : c
      ));
    } catch (error) {
      console.error('Error regenerating follow-up suggestion:', error);
      setFollowUpError("Couldn't write a suggestion. Try again in a moment.");
    } finally {
      setFollowUpLoading(false);
    }
  };

  const [addingToCalendar, setAddingToCalendar] = useState(false);
  const [addedToCalendar, setAddedToCalendar] = useState(false);

  const handleAddSuggestionToCalendar = async (suggestion: FollowUpSuggestion) => {
    if (!followUpDialogContact || !permissions.currentStoreId) return;
    setAddingToCalendar(true);
    try {
      const contactName = `${followUpDialogContact.firstName || ''} ${followUpDialogContact.lastName || ''}`.trim() || followUpDialogContact.email || 'Contact';
      const suggestedDate = suggestion.suggestedDate instanceof Date
        ? suggestion.suggestedDate
        : new Date(suggestion.suggestedDate);
      const normalizedDate = new Date(suggestedDate);
      normalizedDate.setHours(0, 0, 0, 0);

      await api.queuePost(`/calendar-events?storeId=${permissions.currentStoreId}`, {
        id: crypto.randomUUID(),
        title: `Follow-up: ${contactName}`,
        description: suggestion.message,
        date: normalizedDate,
        type: 'followup',
        contactId: followUpDialogContact.id,
        businessId: followUpDialogContact.businessId,
        priority: suggestion.priority || 'medium',
        status: 'scheduled',
      }, { label: `Schedule follow-up · ${contactName}` });

      setAddedToCalendar(true);
    } catch (err) {
      console.error('Failed to add to calendar:', err);
    } finally {
      setAddingToCalendar(false);
    }
  };

  const [cadences, setCadences] = useState<FollowUpCadenceDraft[]>([]);
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [scheduleSaved, setScheduleSaved] = useState('');
  const schedulePeople = useStorePeople({ storeId: followUpDialogContact?.storeId || permissions.currentStoreId });
  useEffect(() => {
    setCadences(toDrafts(followUpDialogContact?.followUpCadences));
    setScheduleSaved('');
    // Reset only when a different contact opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [followUpDialogContact?.id]);

  const saveSchedule = async () => {
    if (!followUpDialogContact) return;
    setSavingSchedule(true);
    setScheduleSaved('');
    try {
      const updated = await api.patch<Contact>(`/contacts/${followUpDialogContact.id}`, {
        followUpCadences: toPayload(cadences),
      });
      const next = {
        ...followUpDialogContact,
        followUpCadences: updated.followUpCadences || [],
        suggestedFollowUpDate: updated.suggestedFollowUpDate ? new Date(updated.suggestedFollowUpDate) : null,
        suggestedFollowUpNote: updated.suggestedFollowUpNote ?? null,
      };
      setFollowUpDialogContact(next);
      setContacts((prev) => prev.map((contact) => (contact.id === next.id ? { ...contact, ...next } : contact)));
      setCadences(toDrafts(next.followUpCadences));
      setScheduleSaved(next.followUpCadences.length && next.suggestedFollowUpDate
        ? `Saved. Next follow-up ${new Date(next.suggestedFollowUpDate).toLocaleDateString()}.`
        : 'Repeating follow-ups removed.');
    } catch (err) {
      setScheduleSaved(err instanceof Error ? err.message : 'Could not save the schedule');
    } finally {
      setSavingSchedule(false);
    }
  };

  const scheduleChosenDate = async () => {
    if (!followUpDialogContact || !permissions.currentStoreId || !customFollowUpDate) return;
    setAddingToCalendar(true);
    try {
      const contactName = getContactName(followUpDialogContact);
      const [year, month, day] = customFollowUpDate.split('-').map(Number);
      const normalizedDate = new Date(year, (month || 1) - 1, day || 1, 12, 0, 0, 0);
      const note = followUpDialogContact.suggestedFollowUpNote || `Follow up with ${contactName}`;
      await api.queuePost(`/calendar-events?storeId=${permissions.currentStoreId}`, {
        id: crypto.randomUUID(),
        title: `Follow-up: ${contactName}`,
        description: note,
        date: normalizedDate,
        type: 'followup',
        contactId: followUpDialogContact.id,
        businessId: followUpDialogContact.businessId,
        priority: followUpDialogContact.suggestedFollowUpPriority || 'medium',
        status: 'scheduled',
      }, { label: `Schedule follow-up · ${contactName}` });
      await api.queuePatch(`/contacts/${followUpDialogContact.id}`, {
        suggestedFollowUpDate: normalizedDate.toISOString(),
        suggestedFollowUpNote: note,
      }, { label: 'Save follow-up date' });
      setContacts((prev) => prev.map((contact) => (
        contact.id === followUpDialogContact.id
          ? { ...contact, suggestedFollowUpDate: normalizedDate, suggestedFollowUpNote: note }
          : contact
      )));
      setAddedToCalendar(true);
    } catch (err) {
      console.error('Failed to schedule follow-up:', err);
    } finally {
      setAddingToCalendar(false);
    }
  };

  const handleCopySuggestion = async (suggestion: FollowUpSuggestion) => {
    try {
      await navigator.clipboard.writeText(suggestion.message);
      setCopyToastOpen(true);
    } catch (err) {
      console.error('Failed to copy text:', err);
    }
  };

  const getContactName = (contact: Contact) => {
    if (contact.firstName || contact.lastName) {
      return `${contact.firstName || ''} ${contact.lastName || ''}`.trim();
    }
    return contact.email || contact.phone || 'Unnamed contact';
  };

  const getStatusColor = (status: string) => {
    switch (status) {
      case 'active': return 'success';
      case 'pending': return 'warning';
      case 'closed': return 'error';
      default: return 'info';
    }
  };

  const openQuickReachout = (contact: Contact) => {
    setQuickReachoutContact(contact);
    setQuickReachoutData({ note: '', type: 'call' });
    setQuickReachoutError('');
    setIncludeDonation(false);
    setDonationData(createEmptyDonation(products));
    preAiTextRef.current = null;
    typedPrefixRef.current = '';
    clearTranscript();
  };

  const closeQuickReachout = () => {
    setQuickReachoutContact(null);
    setQuickReachoutData({ note: '', type: 'call' });
    setQuickReachoutError('');
    setIncludeDonation(false);
    setDonationData(createEmptyDonation(products));
    preAiTextRef.current = null;
    typedPrefixRef.current = '';
    if (isListening) stopListening();
    clearTranscript();
  };

  const processWithAI = async () => {
    const original = quickReachoutData.note;
    if (!original.trim()) {
      setQuickReachoutError('Type or dictate something first.');
      return;
    }

    setAiProcessing(true);
    setQuickReachoutError('');
    haptics.tap();

    // Stash the user's pre-AI text so we can still write it to the rawNotes
    // column (audit trail) even though the textarea is about to be replaced.
    preAiTextRef.current = original;

    try {
      const extracted = await extractContactInfo(
        original,
        products.filter(p => p.isActive).map(p => ({
          slug: p.slug,
          name: p.name,
          mouthValue: p.mouthValue,
        })),
      );

      setQuickReachoutData(prev => ({
        ...prev,
        note: extracted.reachoutNote || original,
        type: extracted.reachoutType || prev.type,
      }));

      const donationKeywords = ['gave', 'gave away', 'gave them', 'gave her', 'gave him', 'for free', 'free', 'donated', 'sample', 'treat', 'gift', 'complimentary', 'bundt cake', 'bundtlet', 'bundtini', 'cake', 'coupon', 'tower'];
      const notesLower = original.toLowerCase();
      const hasDonationKeywords = donationKeywords.some(keyword => notesLower.includes(keyword));

      if (extracted.donation || hasDonationKeywords) {
        setIncludeDonation(true);
        if (extracted.donation) {
          const d = extracted.donation;
          const customItems: Record<string, number> = {};
          for (const product of products.filter(p => p.isActive)) {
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
        } else if (hasDonationKeywords) {
          setDonationData(prev => ({
            ...prev,
            cakesDonatedNotes: prev.cakesDonatedNotes || original,
            orderedFromUs: notesLower.includes('order') || notesLower.includes('ordered') || notesLower.includes('ordering') ? true : prev.orderedFromUs,
            followedUp: notesLower.includes('followed up') || notesLower.includes('follow up') ? true : prev.followedUp,
          }));
        }
      }
    } catch {
      // AI failed (offline / quota / etc.) — leave the original text in place
      // and let the marketer save anyway. preAiTextRef stays cleared since
      // the textarea content is still their own words.
      preAiTextRef.current = null;
    } finally {
      setAiProcessing(false);
    }
  };

  const handleQuickReachoutSubmit = async () => {
    if (!quickReachoutContact || !quickReachoutData.note.trim()) {
      setQuickReachoutError('Please enter a note');
      return;
    }

    setQuickReachoutLoading(true);
    setQuickReachoutError('');

    try {
      const reachout: Reachout = {
        id: crypto.randomUUID(),
        date: new Date(),
        note: quickReachoutData.note,
        // Audit trail: if the user tapped "Clean up with AI", store their
        // pre-AI dictation in rawNotes; otherwise it's just a copy of note.
        rawNotes: preAiTextRef.current ?? quickReachoutData.note,
        createdBy: userId || '',
        type: quickReachoutData.type,
        donation: includeDonation ? donationData : undefined,
      };

      const contactName = `${quickReachoutContact.firstName || ''} ${quickReachoutContact.lastName || ''}`.trim()
        || quickReachoutContact.email
        || 'contact';
      await api.queuePatch(`/contacts/${quickReachoutContact.id}`, {
        visitChange: { action: 'add', visit: reachout },
        lastReachoutDate: new Date(),
      }, { label: `Log visit · ${contactName}` });

      // Trigger donation tracker refresh with celebration if donation was included
      if (includeDonation && donationData) {
        const mouths = calculateMouths(donationData, products);
        setLastDonationMouths(mouths);
        triggerRefresh();
      }
      bumpDataVersion();
      haptics.success();

      closeQuickReachout();
      loadData();
    } catch (err: any) {
      setQuickReachoutError(err.message || 'Failed to add reachout');
      haptics.error();
    } finally {
      setQuickReachoutLoading(false);
    }
  };

  const businessPlace = (business: Business) =>
    [business.address, business.city].filter(Boolean).join(', ');

  const saveCorporateAccount = async () => {
    if (!corporateBusiness) return;
    setCorporateSaving(true);
    try {
      const saved = await api.patch<Business>(`/businesses/${corporateBusiness.id}`, corporateAccountPayload(corporateDraft));
      setBusinessRecords((current) => current.map((business) => (
        business.id === corporateBusiness.id ? { ...business, ...saved } : business
      )));
      setCorporateBusiness(null);
      haptics.success();
    } catch (error) {
      console.error('Error saving corporate account:', error);
      haptics.error();
    } finally {
      setCorporateSaving(false);
    }
  };

  const contactCountLabel = (businessId: string) => {
    const count = contacts.filter((contact) => contactBusinessIds(contact).includes(businessId)).length;
    return `${count} contact${count === 1 ? '' : 's'}`;
  };

  const openBusinessEditor = (business: Business) => {
    setEditingBusiness(business);
    setBusinessForm({
      name: business.name || '',
      address: business.address || '',
      city: business.city || '',
      state: business.state || '',
      zipCode: business.zipCode || '',
    });
    setBusinessEditError('');
  };

  const saveBusinessEdits = async () => {
    if (!editingBusiness) return;
    const name = businessForm.name.trim();
    if (!name) {
      setBusinessEditError('Business name is required');
      return;
    }
    setBusinessSaving(true);
    setBusinessEditError('');
    try {
      await api.patch(`/businesses/${editingBusiness.id}`, {
        name,
        address: businessForm.address.trim(),
        city: businessForm.city.trim(),
        state: businessForm.state.trim().toUpperCase(),
        zipCode: businessForm.zipCode.trim(),
      });
      setEditingBusiness(null);
      haptics.success();
      loadData();
    } catch (error) {
      setBusinessEditError(error instanceof Error ? error.message : 'Could not save this business');
      haptics.error();
    } finally {
      setBusinessSaving(false);
    }
  };

  const deleteBusiness = async () => {
    if (!deletingBusiness) return;
    setBusinessDeleting(true);
    setBusinessDeleteError('');
    try {
      const removedId = deletingBusiness.id;
      await api.delete(`/businesses/${removedId}`);
      setDeletingBusiness(null);
      setLastDonationMouths(0);
      triggerRefresh();
      bumpDataVersion();
      haptics.success();
      if (businessFilter === removedId) {
        setPageTab('businesses');
        navigate('/dashboard?tab=businesses');
      }
      loadData();
    } catch (error) {
      setBusinessDeleteError(error instanceof Error ? error.message : 'Could not delete this business');
      haptics.error();
    } finally {
      setBusinessDeleting(false);
    }
  };

  const submitMerge = async () => {
    if (!keepBusiness || !foldBusiness) return;
    try {
      setMergeBusy(true);
      setMergeError('');
      const result = await api.post<{ keptName: string; contacts: number }>(
        `/businesses/${foldBusiness.id}`,
        { action: 'merge', intoId: keepBusiness.id },
      );
      if (businessFilter === foldBusiness.id) navigate(keepBusiness ? `/dashboard?business=${keepBusiness.id}` : '/dashboard');
      setKeepBusiness(null);
      setFoldBusiness(null);
      setImportNotice(`Merged into ${result.keptName}. ${result.contacts} contact${result.contacts === 1 ? '' : 's'} moved.`);
      loadData();
    } catch (error) {
      setMergeError(error instanceof Error ? error.message : 'Could not merge these businesses');
    } finally {
      setMergeBusy(false);
    }
  };

  if (loading) {
    return (
      <Box>
        <Typography variant="h5" sx={{ mb: 2, fontWeight: 600 }}>
          Contacts
        </Typography>
        <ContactsListSkeleton count={isMobile ? 4 : 6} />
      </Box>
    );
  }

  return (
    <Box>
      <PullToRefreshIndicator
        pullDistance={pullState.pullDistance}
        refreshing={pullState.refreshing}
        willTrigger={pullState.willTrigger}
      />
      <Tabs
        value={pageTab}
        onChange={(_event, value: 'contacts' | 'businesses') => {
          setPageTab(value);
          // A business picked from the Businesses tab narrows the list through
          // the URL. Tapping a tab means "show me everything" again.
          if (businessFilter) navigate('/dashboard', { replace: true });
        }}
        sx={{ mb: 2 }}
      >
        <Tab value="contacts" label={`Contacts (${filteredContacts.length})`} />
        <Tab value="businesses" label={`Businesses (${filteredBusinesses.length})`} />
      </Tabs>
      {pageTab === 'contacts' && businessFilter && (
        <Chip
          color="primary"
          variant="outlined"
          label={`Only ${businesses.get(businessFilter) || 'one business'}`}
          onDelete={() => navigate('/dashboard', { replace: true })}
          sx={{ mb: 2, maxWidth: '100%' }}
        />
      )}

      {/* Header */}
      <Paper sx={{ p: 2, mb: 3 }}>
        <Box sx={{ display: 'flex', gap: 2, flexWrap: 'wrap', alignItems: 'center' }}>
          <TextField
            placeholder={pageTab === 'contacts' ? 'Search contact, company, organization type, phone, or notes' : 'Search name, address, city, or contact'}
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            size="small"
            sx={{ flex: '1 1 200px', minWidth: 0, maxWidth: 400 }}
            InputProps={{
              startAdornment: (
                <InputAdornment position="start">
                  <SearchIcon color="action" />
                </InputAdornment>
              ),
            }}
          />
          
          {pageTab === 'contacts' ? (
            <>
              <Autocomplete
                size="small"
                options={businessRecords}
                getOptionLabel={(business) => business.name}
                isOptionEqualToValue={(option, value) => option.id === value.id}
                value={businessRecords.find((business) => business.id === businessFilter) || null}
                onChange={(_event, value) => navigate(value ? `/dashboard?business=${value.id}` : '/dashboard')}
                sx={{ minWidth: 220, flex: '1 1 220px', maxWidth: 320 }}
                renderInput={(params) => (
                  <TextField {...params} label="Business" placeholder="Type a business" />
                )}
              />
              <TextField
                select
                size="small"
                label="Sort"
                value={contactSort}
                onChange={(event) => setContactSort(event.target.value)}
                sx={{ minWidth: 150 }}
              >
                <MenuItem value="newest">Newest</MenuItem>
                <MenuItem value="oldest">Oldest</MenuItem>
                <MenuItem value="last-visit">Last visit</MenuItem>
                <MenuItem value="name">Name</MenuItem>
                <MenuItem value="updated">Date modified</MenuItem>
                <MenuItem value="marketer">Marketer</MenuItem>
              </TextField>
              <Autocomplete
                size="small"
                options={marketers}
                value={marketerFilter || null}
                onChange={(_event, value) => setMarketerFilter(value || '')}
                sx={{ minWidth: 200, flex: '1 1 180px', maxWidth: 260 }}
                renderInput={(params) => (
                  <TextField {...params} label="Visited by" placeholder="Anyone" />
                )}
              />
              <Autocomplete
                size="small"
                options={organizationTypes}
                value={orgTypeFilter || null}
                onChange={(_event, value) => setOrgTypeFilter(value || '')}
                autoHighlight
                sx={{ minWidth: 180, flex: '1 1 180px', maxWidth: 260 }}
                renderInput={(params) => (
                  <TextField {...params} label="Organization type" placeholder="Any type" />
                )}
              />
              <Badge color="primary" badgeContent={extraFilterCount} invisible={extraFilterCount === 0}>
                <Button variant="outlined" onClick={(event) => setFilterAnchor(event.currentTarget)} sx={{ minHeight: 44, flexShrink: 0 }}>
                  More filters
                </Button>
              </Badge>
            </>
          ) : (
            <>
            <FormControlLabel
              control={<Checkbox checked={corporateOnly} onChange={(event) => setCorporateOnly(event.target.checked)} size="small" />}
              label="Corporate accounts"
            />
            <TextField
              select
              size="small"
              label="Sort"
              value={businessSort}
              onChange={(event) => setBusinessSort(event.target.value)}
              sx={{ minWidth: 160 }}
            >
              <MenuItem value="name">Name</MenuItem>
              <MenuItem value="newest">Newest</MenuItem>
              <MenuItem value="contacts">Most contacts</MenuItem>
            </TextField>
            </>
          )}
          
          {canEdit() && (
            <>
              <Button
                variant="outlined"
                startIcon={<UploadIcon />}
                onClick={() => setImportOpen(true)}
                sx={{ minHeight: 44, flexShrink: 0 }}
              >
                Import
              </Button>
              <Button
                variant="contained"
                startIcon={showForm ? <CloseIcon /> : <AddIcon />}
                onClick={() => setShowForm(!showForm)}
                sx={{ minHeight: 44, flexShrink: 0 }}
              >
                {showForm ? 'Cancel' : 'Add Contact'}
              </Button>
            </>
          )}
        </Box>
      </Paper>

      <Popover
        open={Boolean(filterAnchor)}
        anchorEl={filterAnchor}
        onClose={() => setFilterAnchor(null)}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'left' }}
        transformOrigin={{ vertical: 'top', horizontal: 'left' }}
      >
        <Box sx={{ p: 2, width: 320 }}>
          <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 1.5 }}>
            <Typography sx={{ fontWeight: 700 }}>More filters</Typography>
            {extraFilterCount > 0 && (
              <Button size="small" onClick={clearExtraFilters}>Clear</Button>
            )}
          </Box>
          <Stack spacing={1.5}>
            <FormControlLabel
              control={<Checkbox checked={showNoDonationsOnly} onChange={(event) => setShowNoDonationsOnly(event.target.checked)} size="small" />}
              label="No bites"
            />
            <TextField select size="small" label="Status" value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)} fullWidth>
              <MenuItem value="">Any status</MenuItem>
              <MenuItem value="new">New</MenuItem>
              <MenuItem value="contacted">Contacted</MenuItem>
              <MenuItem value="active">Active</MenuItem>
              <MenuItem value="converted">Converted</MenuItem>
              <MenuItem value="inactive">Inactive</MenuItem>
            </TextField>
            <TextField select size="small" label="Follow-up" value={followUpFilter} onChange={(event) => setFollowUpFilter(event.target.value)} fullWidth>
              <MenuItem value="">Any follow-up</MenuItem>
              <MenuItem value="due">Due</MenuItem>
              <MenuItem value="overdue">Overdue</MenuItem>
              <MenuItem value="none">None scheduled</MenuItem>
            </TextField>
            <TextField select size="small" label="Phone or email" value={infoFilter} onChange={(event) => setInfoFilter(event.target.value)} fullWidth>
              <MenuItem value="">Any</MenuItem>
              <MenuItem value="has-phone">Has a phone</MenuItem>
              <MenuItem value="missing-phone">Missing a phone</MenuItem>
              <MenuItem value="has-email">Has an email</MenuItem>
              <MenuItem value="missing-email">Missing an email</MenuItem>
            </TextField>
            <TextField select size="small" label="City" value={cityFilter} onChange={(event) => setCityFilter(event.target.value)} fullWidth>
              <MenuItem value="">Any city</MenuItem>
              {cities.map((city) => (
                <MenuItem key={city} value={city}>{city}</MenuItem>
              ))}
            </TextField>
            <TextField
              type="date"
              size="small"
              label="Modified from"
              value={modifiedFrom}
              onChange={(event) => setModifiedFrom(event.target.value)}
              fullWidth
              InputLabelProps={{ shrink: true }}
            />
            <TextField
              type="date"
              size="small"
              label="Modified to"
              value={modifiedTo}
              onChange={(event) => setModifiedTo(event.target.value)}
              fullWidth
              InputLabelProps={{ shrink: true }}
            />
            <TextField select size="small" label="Last visit" value={visitFilter} onChange={(event) => setVisitFilter(event.target.value)} fullWidth>
              <MenuItem value="">Any time</MenuItem>
              <MenuItem value="week">Visited this week</MenuItem>
              <MenuItem value="older-30">No visit in 30 days</MenuItem>
              <MenuItem value="never">Never visited</MenuItem>
            </TextField>
          </Stack>
        </Box>
      </Popover>

      {/* Contact Form */}
      <Collapse in={showForm && canEdit()}>
        <Paper sx={{ p: 3, mb: 3 }}>
          <ContactForm onSuccess={() => { loadData(); setShowForm(false); }} defaultBusinessId={businessFilter || undefined} />
        </Paper>
      </Collapse>

      {/* Edit Modal */}
      <Suspense fallback={null}>
        {editingContact && (
          <EditContactModal
            contact={editingContact}
            onClose={() => setEditingContact(null)}
            onSuccess={() => { loadData(); setEditingContact(null); }}
          />
        )}
      </Suspense>

      {/* Mobile bottom-sheet with call/text/email/log-visit actions */}
      <Suspense fallback={null}>
        <ContactActionsSheet
          open={!!actionSheetContact}
          contact={actionSheetContact}
          businessName={
            actionSheetContact ? businesses.get(actionSheetContact.businessId) : undefined
          }
          onClose={() => setActionSheetContact(null)}
          onLogVisit={(c) => openQuickReachout(c)}
          onAddFollowUp={(c) => handleOpenFollowUpDialog(c)}
          onGenerateEmail={(c) => setEmailDialogContact(c)}
          onEdit={(c) => setEditingContact(c)}
        />
      </Suspense>

      {/* AI email composer triggered from the bottom sheet */}
      <Suspense fallback={null}>
        {emailDialogContact && (
          <GenerateEmailDialog
            open={!!emailDialogContact}
            onClose={() => setEmailDialogContact(null)}
            contactId={emailDialogContact.id}
            contactName={getContactName(emailDialogContact)}
            onReachoutAdded={() => { loadData(); setEmailDialogContact(null); }}
          />
        )}
      </Suspense>

      {/* Quick Reachout Dialog */}
      <Dialog
        open={!!quickReachoutContact}
        onClose={closeQuickReachout}
        maxWidth="sm"
        fullWidth
        fullScreen={isMobile}
        PaperProps={{
          sx: {
            borderRadius: { xs: 0, sm: 3 },
            overscrollBehavior: 'contain',
          },
        }}
      >
        <DialogTitle sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', pb: 1 }}>
          <Box>
            <Typography variant="h6" sx={{ fontWeight: 600 }}>Quick Reachout</Typography>
            <Typography variant="body2" color="text.secondary">
              {quickReachoutContact && getContactName(quickReachoutContact)}
            </Typography>
          </Box>
          <IconButton onClick={closeQuickReachout} size="small" aria-label="Close">
            <CloseIcon />
          </IconButton>
        </DialogTitle>
        <DialogContent sx={{ pb: 2 }}>
          {quickReachoutError && <Alert severity="error" sx={{ mb: 2 }}>{quickReachoutError}</Alert>}
          {voiceError && isOnline && <Alert severity="warning" sx={{ mb: 2 }}>{voiceError}</Alert>}
          {/* When offline: tell the marketer up-front that AI cleanup &
              dictation are paused but typing + saving still work. */}
          <OnlineOnlyNotice
            feature="Dictation & AI cleanup"
            sx={{ mb: 2 }}
          />

          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: 1 }}>
            {/* Reachout type — compact selector */}
            <TextField
              select
              label="Type"
              value={quickReachoutData.type}
              onChange={(e) => setQuickReachoutData(prev => ({ ...prev, type: e.target.value as 'call' | 'email' | 'meeting' | 'text' | 'other' }))}
              size="small"
              fullWidth
              disabled={quickReachoutLoading}
            >
              <MenuItem value="call">📞 Call</MenuItem>
              <MenuItem value="text">💬 Text</MenuItem>
              <MenuItem value="email">📧 Email</MenuItem>
              <MenuItem value="meeting">🤝 Meeting</MenuItem>
              <MenuItem value="other">📝 Other</MenuItem>
            </TextField>

            {/* Single notes field — what you type or dictate is exactly what
                gets saved. The "Clean up with AI" action below rewrites this
                field in place; there is no second field to confuse with. */}
            <TextField
              label="What happened?"
              multiline
              minRows={isMobile ? 6 : 4}
              maxRows={12}
              value={quickReachoutData.note}
              onChange={(e) => {
                const next = e.target.value;
                setQuickReachoutData(prev => ({ ...prev, note: next }));
                // Any manual edit invalidates the AI provenance snapshot —
                // rawNotes should now mirror what the user actually saved.
                preAiTextRef.current = null;
              }}
              placeholder="Type, or tap Record to dictate. e.g. Stopped by, owner was busy. Left a sample tray."
              fullWidth
              disabled={quickReachoutLoading}
              autoFocus={!isMobile}
            />

            {/* Inline action row: dictate + AI cleanup. Both are gated on
                `isOnline` because both require live network calls (Web
                Speech API recognition + OpenAI). When offline, the buttons
                stay visible but disabled with a tooltip explaining why —
                so the marketer immediately understands what changed. */}
            <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, alignItems: 'center' }}>
              <Tooltip
                title={!isOnline ? 'Dictation needs service' : ''}
                enterTouchDelay={0}
                disableHoverListener={isOnline}
                disableFocusListener={isOnline}
                disableTouchListener={isOnline}
              >
                <span>
                  <Button
                    variant={isListening ? 'contained' : 'outlined'}
                    color={isListening ? 'error' : 'primary'}
                    startIcon={isListening ? <MicOffIcon /> : <MicIcon />}
                    onClick={isListening ? stopListening : startListening}
                    disabled={aiProcessing || quickReachoutLoading || !isOnline}
                    size="small"
                  >
                    {isListening ? 'Stop' : 'Record'}
                  </Button>
                </span>
              </Tooltip>
              {isListening && <Chip label="Listening…" color="error" size="small" />}
              <Box sx={{ flex: 1 }} />
              <Tooltip
                title={!isOnline ? 'AI cleanup needs service' : ''}
                enterTouchDelay={0}
                disableHoverListener={isOnline}
                disableFocusListener={isOnline}
                disableTouchListener={isOnline}
              >
                <span>
                  <Button
                    variant="text"
                    size="small"
                    startIcon={aiProcessing ? <CircularProgress size={14} /> : <AIIcon />}
                    onClick={processWithAI}
                    disabled={aiProcessing || !quickReachoutData.note.trim() || quickReachoutLoading || !isOnline}
                    sx={{ textTransform: 'none' }}
                  >
                    {aiProcessing ? 'Cleaning up…' : 'Clean up with AI'}
                  </Button>
                </span>
              </Tooltip>
            </Box>

            {/* Donation Toggle */}
            <Divider sx={{ my: 1 }} />
            <FormControlLabel
              control={
                <Switch
                  checked={includeDonation}
                  onChange={(e) => setIncludeDonation(e.target.checked)}
                  disabled={quickReachoutLoading}
                />
              }
              label={
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                  <CakeIcon fontSize="small" />
                  <Typography>Handed out bites</Typography>
                </Box>
              }
            />

            {/* Donation Fields */}
            <Collapse in={includeDonation}>
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, mt: 1, p: 2, bgcolor: 'grey.50', borderRadius: 2 }}>
                <Typography variant="subtitle2" sx={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: 1 }}>
                  <CakeIcon fontSize="small" color="primary" />
                  Products
                  {includeDonation && (
                    <Chip 
                      label={`${calculateMouths(donationData, products)} bites`} 
                      size="small" 
                      color="primary" 
                      sx={{ ml: 'auto' }}
                    />
                  )}
                </Typography>

                <DonationProductFields
                  products={products}
                  donationData={donationData}
                  onChange={setDonationData}
                />

                <TextField
                  label="Notes"
                  size="small"
                  fullWidth
                  value={donationData.cakesDonatedNotes || ''}
                  onChange={(e) => setDonationData(prev => ({ ...prev, cakesDonatedNotes: e.target.value }))}
                  placeholder="Any notes about this drop..."
                  disabled={quickReachoutLoading}
                />

                <Box sx={{ display: 'flex', gap: 2, flexWrap: 'wrap' }}>
                  <FormControlLabel
                    control={
                      <Checkbox
                        checked={donationData.orderedFromUs}
                        onChange={(e) => setDonationData(prev => ({ ...prev, orderedFromUs: e.target.checked }))}
                        disabled={quickReachoutLoading}
                      />
                    }
                    label="Ordered from us?"
                  />
                  <FormControlLabel
                    control={
                      <Checkbox
                        checked={donationData.followedUp}
                        onChange={(e) => setDonationData(prev => ({
                          ...prev,
                          followedUp: e.target.checked,
                          noFollowUp: e.target.checked ? false : prev.noFollowUp,
                        }))}
                        disabled={quickReachoutLoading}
                      />
                    }
                    label="Followed up?"
                  />
                  <FormControlLabel
                    control={
                      <Checkbox
                        checked={donationData.noFollowUp === true}
                        onChange={(e) => setDonationData(prev => ({
                          ...prev,
                          noFollowUp: e.target.checked,
                          followedUp: e.target.checked ? false : prev.followedUp,
                        }))}
                        disabled={quickReachoutLoading}
                      />
                    }
                    label="No follow-up needed"
                  />
                </Box>
                <Typography variant="caption" color="text.secondary">
                  No follow-up needed clears any pending reminder for this contact.
                </Typography>
              </Box>
            </Collapse>
          </Box>
        </DialogContent>
        <DialogActions sx={{ p: 2 }}>
          <Button onClick={closeQuickReachout}>Cancel</Button>
          <Button
            variant="contained"
            onClick={handleQuickReachoutSubmit}
            disabled={quickReachoutLoading || !quickReachoutData.note.trim()}
            startIcon={quickReachoutLoading ? <CircularProgress size={20} color="inherit" /> : <AddIcon />}
          >
            {quickReachoutLoading ? 'Saving...' : 'Add Reachout'}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Content */}
      <Grid container spacing={3}>
        <Grid size={{ xs: 12 }}>
          {pageTab === 'businesses' ? (
            filteredBusinesses.length === 0 ? (
              <Paper sx={{ p: 4, textAlign: 'center' }}>
                <Typography color="text.secondary">
                  {searchTerm || corporateOnly ? 'No businesses match your search' : 'No businesses yet. Add one when you add a contact.'}
                </Typography>
              </Paper>
            ) : (
              <Grid container spacing={2}>
                {visibleBusinesses.map((business) => {
                  const people = contactsByBusiness.get(business.id) ?? [];
                  const place = [business.address, business.city, business.state, business.zipCode].filter(Boolean).join(', ');
                  return (
                    <Grid size={{ xs: 12, sm: 6, xl: 4 }} key={business.id}>
                      <Card
                        sx={{ cursor: 'pointer', height: '100%', '&:hover': { transform: 'translateY(-2px)', boxShadow: 4 } }}
                        onClick={() => {
                          setPageTab('contacts');
                          navigate(`/dashboard?business=${business.id}`);
                        }}
                      >
                        <CardContent sx={{ '&:last-child': { pb: 2 } }}>
                          <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 1 }}>
                            <Box sx={{ flex: 1, minWidth: 0 }}>
                              <Typography variant="h6" sx={{ fontWeight: 600, lineHeight: 1.3 }}>{business.name}</Typography>
                              {place && (
                                <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>{place}</Typography>
                              )}
                            </Box>
                            {canEdit() && (
                              <IconButton
                                aria-label={`More actions for ${business.name}`}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  setBusinessMenu({ anchor: event.currentTarget, business });
                                }}
                                sx={{ width: 44, height: 44, flexShrink: 0, mt: -1, mr: -1 }}
                              >
                                <MoreVertIcon />
                              </IconButton>
                            )}
                          </Box>
                          <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', mt: 1.5 }}>
                            <Chip
                              size="small"
                              label={`${people.length} contact${people.length === 1 ? '' : 's'}`}
                            />
                            {business.isCorporateAccount && (
                              <Chip size="small" color="primary" variant="outlined" label="Corporate account" />
                            )}
                          </Box>
                        </CardContent>
                      </Card>
                    </Grid>
                  );
                })}
              </Grid>
            )
          ) : filteredContacts.length === 0 ? (
            <Paper sx={{ p: 4, textAlign: 'center' }}>
              <Typography color="text.secondary">
                {searchTerm || businessFilter ? 'No contacts match your search' : 'No contacts yet. Add your first contact!'}
              </Typography>
              {businessFilter && (
                <Button sx={{ mt: 1, minHeight: 44 }} onClick={() => navigate('/dashboard', { replace: true })}>
                  Show all contacts
                </Button>
              )}
            </Paper>
          ) : (
            <Grid container spacing={2}>
              {visibleContacts.map((contact) => (
                <Grid size={{ xs: 12, sm: 6, xl: 4 }} key={contact.id}>
                  <Card 
                    sx={{ 
                      cursor: 'pointer',
                      transition: 'all 0.2s',
                      '&:hover': { transform: 'translateY(-2px)', boxShadow: 4 },
                    }}
                    onClick={() => handleContactClick(contact)}
                  >
                    <CardContent>
                      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', mb: 1 }}>
                        <Typography variant="h6" sx={{ fontWeight: 600 }}>
                          {getContactName(contact)}
                        </Typography>
                        {contactStatusLabel(contact) && (
                          <Chip
                            label={contactStatusLabel(contact)}
                            size="small"
                            color={getStatusColor(contactStatusLabel(contact) || 'new') as any}
                          />
                        )}
                      </Box>
                      
                      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, mb: 2 }}>
                        {(() => {
                          const visit = lastVisit(contact.reachouts);
                          return (
                            <Typography variant="caption" color="text.secondary">
                              {!visit
                                ? 'No visits yet'
                                : visit.createdByName
                                  ? `Last visit by ${connectionValue(visit.createdByName, visit.date)}`
                                  : `Last visit ${connectionValue(null, visit.date) || ''}`}
                            </Typography>
                          );
                        })()}
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                          <BusinessIcon fontSize="small" color="action" />
                          <Typography variant="body2" color="text.secondary">
                            {contactBusinessIds(contact).map((id) => businesses.get(id) || id).join(', ')}
                          </Typography>
                        </Box>
                        
                        {contact.email && (
                          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                            <EmailIcon fontSize="small" color="action" />
                            <Typography variant="body2" color="text.secondary">{contact.email}</Typography>
                          </Box>
                        )}
                        
                        {contact.phone && (
                          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                            <PhoneIcon fontSize="small" color="action" />
                            <PhoneLink phone={contact.phone} stopPropagation />
                          </Box>
                        )}
                      </Box>

                      <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
                        {contact.organizationType && (
                          <Chip label={contact.organizationType} size="small" variant="outlined" />
                        )}
                        {contactBusinessIds(contact).some((id) => businessRecords.some((business) => business.id === id && business.isCorporateAccount)) && (
                          <Chip label="Corporate account" size="small" color="primary" variant="outlined" />
                        )}
                        <Chip 
                          label={`${contact.reachouts.length} reachouts`} 
                          size="small" 
                          variant="outlined"
                        />
                        {contact.suggestedFollowUpDate && (
                          <Chip 
                            icon={<CalendarIcon />}
                            label={contact.suggestedFollowUpDate.toLocaleDateString()} 
                            size="small" 
                            color="warning"
                            variant="outlined"
                          />
                        )}
                      </Box>

                      {contact.personalDetails && (
                        <Alert severity="info" sx={{ mt: 2, py: 0 }} icon={<PersonIcon fontSize="small" />}>
                          <Typography variant="body2">{contact.personalDetails}</Typography>
                        </Alert>
                      )}
                    </CardContent>
                    
                    <CardActions sx={{ justifyContent: 'space-between', pt: 0, px: 2, pb: 1.5 }}>
                      <Button
                        size="small"
                        variant="outlined"
                        color="primary"
                        startIcon={<AddCommentIcon />}
                        onClick={(e) => {
                          e.stopPropagation();
                          openQuickReachout(contact);
                        }}
                      >
                        Quick Reachout
                      </Button>
                      <Button
                        size="small"
                        variant="outlined"
                        color="secondary"
                        startIcon={followUpLoading && followUpDialogContact?.id === contact.id ? <CircularProgress size={16} /> : <CalendarIcon />}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleOpenFollowUpDialog(contact);
                        }}
                        disabled={followUpLoading}
                      >
                        Follow-up
                      </Button>
                    </CardActions>
                  </Card>
                </Grid>
              ))}
            </Grid>
          )}
          {pageTab === 'contacts' && filteredContacts.length > 0 && (
            <ListFooter shown={visibleContacts.length} total={filteredContacts.length} noun="contacts" sentinelRef={contactSentinelRef} />
          )}
          {pageTab === 'businesses' && filteredBusinesses.length > 0 && (
            <ListFooter shown={visibleBusinesses.length} total={filteredBusinesses.length} noun="businesses" sentinelRef={businessSentinelRef} />
          )}
        </Grid>

        {/* Follow-up Suggestions Dialog */}
        <Dialog open={followUpDialogOpen} onClose={handleCloseFollowUpDialog} maxWidth="sm" fullWidth>
          <DialogTitle sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <Box>
              <Typography variant="h6">Follow-up Suggestions</Typography>
              {followUpDialogContact && (
                <Typography variant="body2" color="text.secondary">
                  {getContactName(followUpDialogContact)}
                </Typography>
              )}
            </Box>
            <IconButton onClick={handleCloseFollowUpDialog} size="small">
              <CloseIcon />
            </IconButton>
          </DialogTitle>
          <DialogContent>
            {followUpDialogContact && (
              <Box sx={{ mb: 2, p: 2, bgcolor: 'grey.100', borderRadius: 1 }}>
                <Typography variant="subtitle2" sx={{ fontWeight: 600 }}>
                  {contactBusinessIds(followUpDialogContact).map((id) => businesses.get(id) || id).join(', ')}
                </Typography>
                {followUpDialogContact.email && (
                  <Typography variant="body2" color="text.secondary">
                    {followUpDialogContact.email}
                  </Typography>
                )}
              </Box>
            )}

            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, mb: 2 }}>
              <TextField
                type="date"
                label="Follow up on"
                value={customFollowUpDate}
                onChange={(event) => {
                  setCustomFollowUpDate(event.target.value);
                  setAddedToCalendar(false);
                }}
                InputLabelProps={{ shrink: true }}
                inputProps={{
                  min: (() => {
                    const today = new Date();
                    const month = String(today.getMonth() + 1).padStart(2, '0');
                    const day = String(today.getDate()).padStart(2, '0');
                    return `${today.getFullYear()}-${month}-${day}`;
                  })(),
                }}
                fullWidth
                helperText="Pick any day. This adds them to the planning calendar."
              />
              {addedToCalendar ? (
                <Alert severity="success" sx={{ py: 0.5 }}>Added to the calendar.</Alert>
              ) : (
                <Button
                  variant="contained"
                  onClick={scheduleChosenDate}
                  disabled={!customFollowUpDate || addingToCalendar}
                  sx={{ bgcolor: '#f5c842', color: '#2d2d2d', fontWeight: 700, '&:hover': { bgcolor: '#e8b923' } }}
                >
                  {addingToCalendar ? 'Scheduling…' : 'Schedule this date'}
                </Button>
              )}
            </Box>

            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, mb: 2, pt: 2, borderTop: 1, borderColor: 'divider' }}>
              <FollowUpCadencesFields
                value={cadences}
                onChange={(next) => { setCadences(next); setScheduleSaved(''); }}
                people={schedulePeople}
                creatorName={followUpDialogContact?.createdByName}
                disabled={savingSchedule}
              />
              {scheduleSaved && <Alert severity="info" sx={{ py: 0.5 }}>{scheduleSaved}</Alert>}
              <Button
                variant="outlined"
                onClick={saveSchedule}
                disabled={savingSchedule || !followUpDialogContact || !draftsChanged(cadences, followUpDialogContact.followUpCadences)}
                sx={{ alignSelf: 'flex-start' }}
              >
                {savingSchedule ? 'Saving…' : 'Save follow-ups'}
              </Button>
            </Box>

            {followUpError && <Alert severity="error" sx={{ mb: 2 }}>{followUpError}</Alert>}
            {followUpLoading ? (
              <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', py: 4 }}>
                <CircularProgress sx={{ mb: 2 }} />
                <Typography color="text.secondary">
                  Generating follow-up suggestions...
                </Typography>
              </Box>
            ) : followUpSuggestions.length === 0 ? null : (
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                {followUpSuggestions.map((suggestion, index) => {
                  const sugDate = suggestion.suggestedDate instanceof Date
                    ? suggestion.suggestedDate
                    : new Date(suggestion.suggestedDate);
                  return (
                    <Card key={index} variant="outlined">
                      <CardContent sx={{ pb: 1 }}>
                        <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', mb: 1 }}>
                          <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
                            <Chip label={suggestion.type} size="small" />
                            <Chip
                              label={suggestion.priority}
                              size="small"
                              color={suggestion.priority === 'high' ? 'error' : suggestion.priority === 'medium' ? 'warning' : 'default'}
                            />
                          </Box>
                          <IconButton size="small" onClick={() => handleCopySuggestion(suggestion)} title="Copy message">
                            <ContentCopyIcon fontSize="small" />
                          </IconButton>
                        </Box>
                        <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
                          📅 {sugDate.toLocaleDateString()}
                        </Typography>
                        <Typography variant="body2" sx={{ mb: 1.5 }}>
                          {suggestion.message}
                        </Typography>
                        {addedToCalendar ? (
                          <Alert severity="success" sx={{ py: 0.5 }} icon={<CheckIcon fontSize="small" />}>
                            Added to calendar for {sugDate.toLocaleDateString()}
                          </Alert>
                        ) : (
                          <Button
                            variant="contained"
                            size="small"
                            fullWidth
                            startIcon={addingToCalendar ? <CircularProgress size={16} color="inherit" /> : <EventAvailableIcon />}
                            onClick={() => handleAddSuggestionToCalendar(suggestion)}
                            disabled={addingToCalendar}
                          >
                            {addingToCalendar ? 'Adding...' : 'Add to Calendar'}
                          </Button>
                        )}
                      </CardContent>
                    </Card>
                  );
                })}
              </Box>
            )}
          </DialogContent>
          <DialogActions>
            <Button 
              onClick={handleRegenerateFollowUp} 
              disabled={followUpLoading || !followUpDialogContact}
              startIcon={followUpLoading ? <CircularProgress size={16} /> : <RefreshIcon />}
            >
              Regenerate Followup
            </Button>
            <Button onClick={handleCloseFollowUpDialog}>Close</Button>
          </DialogActions>
        </Dialog>

        <Dialog
          open={!!keepBusiness}
          onClose={() => { if (!mergeBusy) setKeepBusiness(null); }}
          fullWidth
          maxWidth="sm"
        >
          <DialogTitle>Merge duplicate</DialogTitle>
          <DialogContent>
            {keepBusiness && (
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: 0.5 }}>
                <Typography variant="body2" color="text.secondary">
                  Pick the duplicate. Its contacts, visits, and calendar items move to the business you keep, and the duplicate is removed.
                </Typography>
                <Autocomplete
                  options={businessRecords.filter((business) => business.id !== keepBusiness.id)}
                  getOptionLabel={(business) => business.name}
                  isOptionEqualToValue={(option, value) => option.id === value.id}
                  value={foldBusiness}
                  onChange={(_event, value) => setFoldBusiness(value)}
                  renderOption={(props, business) => {
                    const { key, ...optionProps } = props as typeof props & { key: string };
                    return (
                      <Box component="li" key={key} {...optionProps} sx={{ display: 'block !important', py: 1 }}>
                        <Typography sx={{ fontWeight: 600 }}>{business.name}</Typography>
                        <Typography variant="caption" color="text.secondary">
                          {[businessPlace(business), contactCountLabel(business.id)].filter(Boolean).join(' · ')}
                        </Typography>
                      </Box>
                    );
                  }}
                  renderInput={(params) => <TextField {...params} label="Duplicate" placeholder="Type a business name" autoFocus />}
                />
                <Box sx={{ border: 1, borderColor: 'divider', borderRadius: 2, overflow: 'hidden' }}>
                  <Box sx={{ p: 1.5, bgcolor: 'action.hover' }}>
                    <Typography variant="overline" color="text.secondary" sx={{ lineHeight: 1.5 }}>Keep</Typography>
                    <Typography sx={{ fontWeight: 650 }}>{keepBusiness.name}</Typography>
                    <Typography variant="caption" color="text.secondary">
                      {[businessPlace(keepBusiness), contactCountLabel(keepBusiness.id)].filter(Boolean).join(' · ')}
                    </Typography>
                  </Box>
                  <Box sx={{ p: 1.5, borderTop: 1, borderColor: 'divider' }}>
                    <Typography variant="overline" color="text.secondary" sx={{ lineHeight: 1.5 }}>Remove</Typography>
                    {foldBusiness ? (
                      <>
                        <Typography sx={{ fontWeight: 650 }}>{foldBusiness.name}</Typography>
                        <Typography variant="caption" color="text.secondary">
                          {[businessPlace(foldBusiness), `${contactCountLabel(foldBusiness.id)} will move`].filter(Boolean).join(' · ')}
                        </Typography>
                      </>
                    ) : (
                      <Typography variant="body2" color="text.secondary">Choose the duplicate above.</Typography>
                    )}
                  </Box>
                </Box>
                {foldBusiness && (
                  <Button
                    startIcon={<SwapIcon />}
                    onClick={() => {
                      setKeepBusiness(foldBusiness);
                      setFoldBusiness(keepBusiness);
                    }}
                    sx={{ minHeight: 44, alignSelf: 'flex-start' }}
                  >
                    Keep {foldBusiness.name} instead
                  </Button>
                )}
                {mergeError && <Alert severity="error">{mergeError}</Alert>}
              </Box>
            )}
          </DialogContent>
          <DialogActions sx={{ px: 2, py: 2, gap: 1, flexDirection: { xs: 'column', sm: 'row' }, alignItems: 'stretch', '& > :not(style)': { m: 0 } }}>
            <Button onClick={() => setKeepBusiness(null)} disabled={mergeBusy} sx={{ minHeight: 44 }}>
              Cancel
            </Button>
            <Button
              variant="contained"
              color="primary"
              onClick={submitMerge}
              disabled={mergeBusy || !foldBusiness}
              sx={{ minHeight: 44 }}
            >
              {mergeBusy ? 'Merging…' : 'Merge'}
            </Button>
          </DialogActions>
        </Dialog>

        <Dialog open={!!corporateBusiness} onClose={() => { if (!corporateSaving) setCorporateBusiness(null); }} fullWidth maxWidth="xs">
          <DialogTitle>{corporateBusiness?.name}</DialogTitle>
          <DialogContent>
            <Box sx={{ pt: 1 }}>
              <CorporateAccountEditor value={corporateDraft} onChange={setCorporateDraft} disabled={corporateSaving} />
            </Box>
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setCorporateBusiness(null)} disabled={corporateSaving}>Cancel</Button>
            <Button variant="contained" onClick={saveCorporateAccount} disabled={corporateSaving}>
              {corporateSaving ? 'Saving…' : 'Save'}
            </Button>
          </DialogActions>
        </Dialog>

        <Dialog
          open={!!editingBusiness}
          onClose={() => { if (!businessSaving) setEditingBusiness(null); }}
          fullWidth
          maxWidth="sm"
        >
          <DialogTitle>Edit business</DialogTitle>
          <DialogContent>
            <Box sx={{ pt: 1, display: 'flex', flexDirection: 'column', gap: 2 }}>
              <TextField
                label="Business name"
                value={businessForm.name}
                onChange={(event) => setBusinessForm({ ...businessForm, name: event.target.value })}
                required
                fullWidth
                autoFocus
              />
              <AddressPicker
                value={{
                  address: businessForm.address,
                  city: businessForm.city,
                  state: businessForm.state,
                  zipCode: businessForm.zipCode,
                }}
                onChange={(address) => setBusinessForm({
                  ...businessForm,
                  address: address.address,
                  city: address.city,
                  state: address.state,
                  zipCode: address.zipCode,
                })}
                label="Street address"
                fullWidth
              />
              <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '2fr 1fr 1fr' }, gap: 2 }}>
                <TextField
                  label="City"
                  value={businessForm.city}
                  onChange={(event) => setBusinessForm({ ...businessForm, city: event.target.value })}
                  fullWidth
                />
                <TextField
                  label="State"
                  value={businessForm.state}
                  onChange={(event) => setBusinessForm({ ...businessForm, state: event.target.value.toUpperCase() })}
                  placeholder="CA"
                  inputProps={{ maxLength: 2 }}
                  fullWidth
                />
                <TextField
                  label="Zip code"
                  value={businessForm.zipCode}
                  onChange={(event) => setBusinessForm({ ...businessForm, zipCode: event.target.value })}
                  inputProps={{ maxLength: 10 }}
                  fullWidth
                />
              </Box>
              <Typography variant="body2" color="text.secondary">
                Contacts, visits, and bites stay attached to this business.
              </Typography>
              {businessEditError && <Alert severity="error">{businessEditError}</Alert>}
            </Box>
          </DialogContent>
          <DialogActions sx={{ px: 2, py: 2, gap: 1 }}>
            <Button onClick={() => setEditingBusiness(null)} disabled={businessSaving} sx={{ minHeight: 44 }}>
              Cancel
            </Button>
            <Button variant="contained" onClick={saveBusinessEdits} disabled={businessSaving || !businessForm.name.trim()} sx={{ minHeight: 44 }}>
              {businessSaving ? 'Saving…' : 'Save'}
            </Button>
          </DialogActions>
        </Dialog>

        <Dialog
          open={!!deletingBusiness}
          onClose={() => { if (!businessDeleting) setDeletingBusiness(null); }}
          fullWidth
          maxWidth="xs"
        >
          <DialogTitle>Delete business</DialogTitle>
          <DialogContent>
            {deletingBusiness && (
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
                <Typography variant="body2">
                  Delete {deletingBusiness.name}? This cannot be undone.
                </Typography>
                {(() => {
                  const primary = contacts.filter((contact) => contact.businessId === deletingBusiness.id);
                  const linked = contacts.filter((contact) => (
                    contact.businessId !== deletingBusiness.id && contactBusinessIds(contact).includes(deletingBusiness.id)
                  ));
                  return (
                    <>
                      {primary.length > 0 && (
                        <Alert severity="warning">
                          {primary.length} contact{primary.length === 1 ? '' : 's'} whose main business is {deletingBusiness.name} will be deleted, including their visits and bites.
                        </Alert>
                      )}
                      {linked.length > 0 && (
                        <Typography variant="body2" color="text.secondary">
                          {linked.length} other contact{linked.length === 1 ? '' : 's'} will stay. This business will be removed from them.
                        </Typography>
                      )}
                    </>
                  );
                })()}
                {businessDeleteError && <Alert severity="error">{businessDeleteError}</Alert>}
              </Box>
            )}
          </DialogContent>
          <DialogActions sx={{ px: 2, py: 2, gap: 1 }}>
            <Button onClick={() => setDeletingBusiness(null)} disabled={businessDeleting} sx={{ minHeight: 44 }}>
              Cancel
            </Button>
            <Button variant="contained" color="error" onClick={deleteBusiness} disabled={businessDeleting} sx={{ minHeight: 44 }}>
              {businessDeleting ? 'Deleting…' : 'Delete'}
            </Button>
          </DialogActions>
        </Dialog>

        <Menu
          anchorEl={businessMenu?.anchor}
          open={!!businessMenu}
          onClose={() => setBusinessMenu(null)}
          anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
          transformOrigin={{ vertical: 'top', horizontal: 'right' }}
        >
          <MenuItem
            sx={{ minHeight: 48 }}
            onClick={() => {
              const business = businessMenu?.business;
              setBusinessMenu(null);
              if (!business) return;
              setPageTab('contacts');
              navigate(`/dashboard?business=${business.id}`);
            }}
          >
            <ListItemIcon><PersonIcon fontSize="small" /></ListItemIcon>
            View contacts
          </MenuItem>
          <MenuItem
            sx={{ minHeight: 48 }}
            onClick={() => {
              const business = businessMenu?.business;
              setBusinessMenu(null);
              if (!business) return;
              openBusinessEditor(business);
            }}
          >
            <ListItemIcon><EditIcon fontSize="small" /></ListItemIcon>
            Edit business
          </MenuItem>
          <MenuItem
            sx={{ minHeight: 48 }}
            onClick={() => {
              const business = businessMenu?.business;
              setBusinessMenu(null);
              if (!business) return;
              setCorporateBusiness(business);
              setCorporateDraft(corporateAccountFromBusiness(business));
            }}
          >
            <ListItemIcon><BusinessIcon fontSize="small" /></ListItemIcon>
            Corporate account
          </MenuItem>
          <MenuItem
            sx={{ minHeight: 48 }}
            onClick={() => {
              const business = businessMenu?.business;
              setBusinessMenu(null);
              if (!business) return;
              setMergeError('');
              setFoldBusiness(null);
              setKeepBusiness(business);
            }}
          >
            <ListItemIcon><MergeIcon fontSize="small" /></ListItemIcon>
            Merge a duplicate into this
          </MenuItem>
          {moveTargets.length > 0 && (
            <MenuItem
              sx={{ minHeight: 48 }}
              onClick={() => {
                const business = businessMenu?.business;
                setBusinessMenu(null);
                if (business) setMoveStart(business.id);
              }}
            >
              <ListItemIcon><StoreMoveIcon fontSize="small" /></ListItemIcon>
              Move to another store
            </MenuItem>
          )}
          <MenuItem
            sx={{ minHeight: 48, color: 'error.main' }}
            onClick={() => {
              const business = businessMenu?.business;
              setBusinessMenu(null);
              if (!business) return;
              setBusinessDeleteError('');
              setDeletingBusiness(business);
            }}
          >
            <ListItemIcon sx={{ color: 'error.main' }}><DeleteIcon fontSize="small" /></ListItemIcon>
            Delete business
          </MenuItem>
        </Menu>

        <ImportCustomersDialog
          open={importOpen}
          storeId={permissions.currentStoreId || ''}
          onClose={() => setImportOpen(false)}
          onImported={(summary) => {
            setImportNotice(summary);
            loadData();
          }}
        />
        {permissions.currentStoreId && (
          <MoveToStoreDialog
            open={moveStart !== null}
            onClose={() => setMoveStart(null)}
            sourceStoreId={permissions.currentStoreId}
            businesses={movableBusinesses}
            initialSelected={moveStart ? [moveStart] : []}
            onMoved={(summary, movedIds) => {
              setImportNotice(summary);
              if (businessFilter && movedIds.includes(businessFilter)) navigate('/dashboard?tab=businesses');
              triggerRefresh();
              bumpDataVersion();
              loadData();
            }}
          />
        )}
        <Snackbar
          open={!!importNotice}
          autoHideDuration={4000}
          onClose={() => setImportNotice('')}
          message={importNotice}
          anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
        />

        {/* Copy Toast Notification */}
        <Snackbar
          open={copyToastOpen}
          autoHideDuration={3000}
          onClose={() => setCopyToastOpen(false)}
          message="Reachout copied to clipboard"
          anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
        />
      </Grid>
    </Box>
  );
}

/**
 * Bottom of a long list: an invisible marker that loads the next page when
 * it scrolls into view, and a quiet "Showing 50 of 812" so people know more
 * is coming.
 */
function ListFooter({ shown, total, noun, sentinelRef }: {
  shown: number;
  total: number;
  noun: string;
  sentinelRef: (node: HTMLDivElement | null) => void;
}) {
  // A short list that fits on one page needs no footer.
  if (shown >= total && total <= LIST_PAGE_SIZE) return null;
  return (
    <Box sx={{ py: 2, textAlign: 'center' }}>
      {shown < total && <div ref={sentinelRef} style={{ height: 1 }} aria-hidden />}
      <Typography variant="caption" color="text.secondary">
        {shown < total ? `Showing ${shown} of ${total} ${noun}` : `All ${total} ${noun}`}
      </Typography>
    </Box>
  );
}
