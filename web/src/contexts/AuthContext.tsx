import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { useUser, useAuth as useClerkAuth } from '@clerk/react';
import { api, setTokenGetter } from '../api/client';
import { setOfflineUser } from '../utils/offlineQueue';
import type { StorePermission } from '../types';

interface UserData {
  uid: string;
  email: string;
  displayName?: string;
  createdAt: Date;
  isGlobalAdmin: boolean;
  storePermissions: StorePermission[];
}

interface AuthContextType {
  userId: string | null;
  userEmail: string | null;
  userData: UserData | null;
  loading: boolean;
  isSignedIn: boolean;
  /** True once the user has accepted the current Terms of Service and Privacy Policy. */
  termsAccepted: boolean;
  acceptTerms: () => Promise<void>;
  /**
   * The /me response this sign-in loaded, so permissions can use it instead of
   * asking for it again (that second request held up every page by a round trip).
   */
  meResponse: unknown;
}

type MeResponse = {
  user: { uid: string; email: string; displayName?: string; createdAt: string; isGlobalAdmin: boolean; termsAccepted?: boolean } | null;
  storePermissions: { storeId: string; canEdit: boolean }[];
  termsVersion?: string;
  stores?: { id: string }[];
  organizations?: { isAdmin: boolean; stores: { id: string }[] }[];
};

const localAcceptanceKey = (uid: string) => `mp_terms_accepted_${uid}`;

function readLocalAcceptance(uid: string): string | null {
  try { return localStorage.getItem(localAcceptanceKey(uid)); } catch { return null; }
}

function writeLocalAcceptance(uid: string, version: string) {
  try { localStorage.setItem(localAcceptanceKey(uid), version); } catch { /* private mode */ }
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const { isSignedIn, userId, getToken } = useClerkAuth();
  const { user } = useUser();
  const [userData, setUserData] = useState<UserData | null>(null);
  const [meResponse, setMeResponse] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [termsVersion, setTermsVersion] = useState<string | null>(null);

  useEffect(() => {
    setTokenGetter(() => getToken());
  }, [getToken]);

  // Saves waiting on this phone are only sent by the account that made them.
  useEffect(() => {
    setOfflineUser(isSignedIn && userId ? userId : null);
    return () => setOfflineUser(null);
  }, [isSignedIn, userId]);

  useEffect(() => {
    if (isSignedIn === undefined) {
      // Clerk hasn't loaded yet — stay in loading state
      return;
    }

    if (!isSignedIn || !userId) {
      setUserData(null);
      setMeResponse(null);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setUserData(null);
    setMeResponse(null);
    loadUserData(() => cancelled);
    return () => { cancelled = true; };
  }, [isSignedIn, userId]);

  function applyTerms(me: MeResponse) {
    setTermsVersion(me.termsVersion ?? null);
    // Older API without the field: don't lock people out.
    const accepted = me.user?.termsAccepted ?? !me.termsVersion;
    // Offline, /me can come from a cache saved before the user accepted. Trust
    // the copy this device saved at accept time so they aren't stuck on the gate.
    const acceptedHere = !!me.user && !!me.termsVersion
      && readLocalAcceptance(me.user.uid) === me.termsVersion;
    setTermsAccepted(accepted || acceptedHere);
  }

  async function acceptTerms() {
    const result = await api.post<{ termsAccepted: boolean }>('/legal/accept', { version: termsVersion });
    if (result.termsAccepted && userId && termsVersion) writeLocalAcceptance(userId, termsVersion);
    setTermsAccepted(result.termsAccepted);
  }

  async function loadUserData(cancelled: () => boolean) {
    try {
      let me = await api.get<MeResponse>('/me');
      if (cancelled()) return;
      if (!me.user) {
        await api.post('/users/sync', {
          email: user?.primaryEmailAddress?.emailAddress || '',
          displayName: user?.fullName || undefined,
        });
        if (cancelled()) return;
        me = await api.get<MeResponse>('/me');
      }
      if (cancelled()) return;
      if (!me.user || me.user.uid !== userId) throw new Error('Could not confirm the signed-in account');
      // Clerk can be signed in while this account has no MarketPollen
      // access. Never walk the whole queue under an unconfirmed account.
      const access = me.user.isGlobalAdmin || !!me.storePermissions?.length || !!me.stores?.length
        || !!me.organizations?.some(org => org.isAdmin && org.stores.length > 0);
      setOfflineUser(me.user.uid, access);
      applyTerms(me);
      setMeResponse(me);
      setUserData({
        uid: me.user.uid,
        email: me.user.email,
        displayName: me.user.displayName,
        createdAt: new Date(me.user.createdAt),
        isGlobalAdmin: me.user.isGlobalAdmin,
        storePermissions: me.storePermissions || [],
      });
    } catch (err) {
      if (cancelled()) return;
      console.error('Error loading user from API:', err);
      setUserData(null);
      setMeResponse(null);
    } finally {
      if (!cancelled()) setLoading(false);
    }
  }

  const value: AuthContextType = {
    userId: userId ?? null,
    userEmail: user?.primaryEmailAddress?.emailAddress ?? null,
    userData,
    loading: loading || isSignedIn === undefined || (!!userData && userData.uid !== userId),
    isSignedIn: !!isSignedIn,
    termsAccepted,
    acceptTerms,
    meResponse,
  };

  return (
    <AuthContext.Provider value={value}>
      {children}
    </AuthContext.Provider>
  );
}
