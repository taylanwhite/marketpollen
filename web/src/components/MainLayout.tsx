import { ReactNode, useState, useEffect } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { usePermissions } from '../contexts/PermissionContext';
import { BundtiniTracker } from './BundtiniTracker';
import { MobileBottomNav } from './MobileBottomNav';
import { UserMenu } from './UserMenu';
import { QuickAddDialog } from './QuickAddDialog';
import { OfflineIndicator } from './OfflineIndicator';
import { OfflineBanner } from './OnlineOnlyNotice';
import { isStoreArchived, isStoreLocked } from '../utils/storeLock';
import { BillingAccessGate } from './BillingAccessGate';
import { DemoBanner } from './DemoBanner';
import { Store } from '../types';
import { api } from '../api/client';
import { prefetchOfflineAssets } from '../utils/prefetchOfflineAssets';
import { useAuth } from '../contexts/AuthContext';
import { visitDraftKey, loadVisitDraft } from '../utils/visitDraft';

// Checked once per page load: MainLayout mounts again on every page.
let checkedForOpenVisitDraft = false;
import {
  AppBar,
  Box,
  Drawer,
  List,
  ListItem,
  ListItemButton,
  ListItemIcon,
  ListItemText,
  Toolbar,
  Divider,
  Alert,
  Button,
  ButtonBase,
  Typography,
} from '@mui/material';
import {
  Assignment as PlanIcon,
  Dashboard as ContactsIcon,
  Cake as CakeIcon,
  Explore as DiscoverIcon,
  Insights as ReportsIcon,
  Storefront as StoreIcon,
  ArrowDropDown as ArrowDropDownIcon,
} from '@mui/icons-material';

const drawerWidth = 220;
const bottomNavHeight = 64;

interface MainLayoutProps {
  children: ReactNode;
}

export function MainLayout({ children }: MainLayoutProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const { permissions, currentOrg, isAdmin, isOrgAdminFn } = usePermissions();

  const [currentStore, setCurrentStore] = useState<Store | null>(null);
  const [hasMultipleStores, setHasMultipleStores] = useState(false);
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const { userId } = useAuth();

  // The page reloaded while "Log a visit" was open (the phone dropped the
  // tab, the app updated, it was swiped closed): open it again. The form
  // fills itself back in from the draft kept on the phone.
  useEffect(() => {
    const key = visitDraftKey(userId, permissions.currentStoreId);
    if (!key || checkedForOpenVisitDraft) return;
    checkedForOpenVisitDraft = true;
    loadVisitDraft(key).then((draft) => {
      if (draft?.open) setQuickAddOpen(true);
    });
  }, [userId, permissions.currentStoreId]);

  useEffect(() => {
    loadCurrentStore();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [permissions.currentStoreId]);

  useEffect(() => {
    // Warm lazy chunks (action sheet, edit modal, email dialog) while the
    // user still has signal. Without this, the first contact-tap in a dead
    // zone shows a blank Suspense fallback.
    prefetchOfflineAssets();
  }, []);

  const loadCurrentStore = async () => {
    if (!permissions.currentStoreId) {
      setCurrentStore(null);
      setHasMultipleStores(false);
      return;
    }

    try {
      const storeList = await api.get<Store[]>('/stores');
      setHasMultipleStores(storeList.length > 1);
      let current = storeList.find((store) => store.id === permissions.currentStoreId) || null;
      if (!current && permissions.currentStoreId) {
        current = await api.get<Store>(`/stores/${permissions.currentStoreId}`).catch(() => null);
      }
      setCurrentStore(current);
    } catch (error) {
      console.error('Error loading store:', error);
    }
  };

  const isStorePicker = location.pathname === '/select-store';
  // People with one store don't need reminding which store they're in.
  const showStoreName = hasMultipleStores && !!currentStore;
  const changeStore = () => {
    if (currentOrg) localStorage.setItem('selectedOrgId', currentOrg.id);
    navigate('/select-store');
  };
  const accessMode = currentOrg?.access?.mode;
  const isDemoStore = !!currentStore?.isDemo;
  // After a failed card's grace period the pages are hidden. After the free
  // trial they stay visible and read-only: the server turns away saves.
  const orgLocked = !isAdmin()
    && !isStorePicker
    && !isDemoStore
    && accessMode === 'payment_locked';
  const isActive = (path: string) => location.pathname === path;

  const navItems = [
    { text: 'Reports', icon: <ReportsIcon />, path: '/reports' },
    { text: 'Plan', icon: <PlanIcon />, path: '/calendar' },
    { text: 'Contacts', icon: <ContactsIcon />, path: '/dashboard' },
    { text: 'Bites', icon: <CakeIcon />, path: '/donations' },
    { text: 'Discover', icon: <DiscoverIcon />, path: '/opportunities' },
  ];

  // Desktop sidebar: goal tracker on top, then primary destinations
  const desktopDrawer = (
    <Box sx={{ height: '100%', display: 'flex', flexDirection: 'column', bgcolor: '#f5f5f5' }}>
      <Toolbar sx={{ justifyContent: 'center', py: 1, flexShrink: 0 }}>
        <Box
          component="img"
          src="/assets/sidemenu-logo-48.png"
          srcSet="/assets/sidemenu-logo-96@2x.png 2x"
          alt="Market Pollen"
          sx={{ height: 48, width: 48, objectFit: 'contain' }}
        />
      </Toolbar>
      <Box sx={{ px: 2, pb: 2, flexShrink: 0 }}>
        <BundtiniTracker />
      </Box>
      <Divider sx={{ borderColor: 'rgba(0,0,0,0.08)', flexShrink: 0 }} />
      <List sx={{ flex: 1, pt: 2, overflowY: 'auto' }}>
        {navItems.map((item) => (
          <ListItem key={item.text} disablePadding>
            <ListItemButton
              onClick={() => navigate(item.path)}
              sx={{
                mx: 1,
                borderRadius: 2,
                mb: 0.5,
                bgcolor: isActive(item.path) ? 'rgba(245, 200, 66, 0.2)' : 'transparent',
                '&:hover': {
                  bgcolor: isActive(item.path) ? 'rgba(245, 200, 66, 0.25)' : 'rgba(0, 0, 0, 0.04)',
                },
              }}
            >
              <ListItemIcon sx={{ color: '#2d2d2d', minWidth: 40 }}>{item.icon}</ListItemIcon>
              <ListItemText
                primary={item.text}
                sx={{
                  '& .MuiListItemText-primary': {
                    color: '#2d2d2d',
                    fontWeight: isActive(item.path) ? 600 : 400,
                  },
                }}
              />
            </ListItemButton>
          </ListItem>
        ))}
      </List>
    </Box>
  );

  if (isStorePicker) {
    return (
      <Box sx={{ minHeight: '100vh', bgcolor: 'background.default' }}>
        {children}
      </Box>
    );
  }

  return (
    <Box sx={{ display: 'flex', minHeight: '100vh' }}>
      <AppBar
        position="fixed"
        elevation={0}
        sx={{
          width: { sm: `calc(100% - ${drawerWidth}px)` },
          ml: { sm: `${drawerWidth}px` },
          bgcolor: '#ffffff',
          color: '#2d2d2d',
          borderBottom: '1px solid rgba(245, 200, 66, 0.4)',
        }}
      >
        <Toolbar
          sx={{
            px: { xs: 1.5, sm: 2 },
            minHeight: { xs: 56, sm: 64 },
            display: 'flex',
            alignItems: 'center',
            gap: { xs: 1, sm: 2 },
          }}
        >
          {/* Logo on the left. With more than one store, the store everything
              is saved to sits under it, and tapping it changes store. */}
          <ButtonBase
            disabled={!showStoreName}
            onClick={changeStore}
            aria-label={showStoreName ? `Store: ${currentStore?.name}. Change store` : undefined}
            sx={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'flex-start',
              justifyContent: 'center',
              flexShrink: 0,
              minHeight: 44,
              maxWidth: { xs: 120, sm: 220 },
              borderRadius: 1,
              textAlign: 'left',
            }}
          >
            <Box
              component="img"
              src="/assets/nav-title-220x40.png"
              srcSet="/assets/nav-title-440x80@2x.png 2x"
              alt="Market Pollen"
              sx={{
                height: { xs: 22, sm: 36 },
                width: 'auto',
                maxWidth: { xs: 108, sm: 200 },
                objectFit: 'contain',
              }}
            />
            {showStoreName && (
              <Box sx={{ display: 'flex', alignItems: 'center', maxWidth: '100%', mt: { xs: 0.25, sm: 0 } }}>
                <StoreIcon sx={{ fontSize: 13, color: '#8a6d00', mr: 0.4, flexShrink: 0 }} />
                <Typography
                  component="span"
                  noWrap
                  sx={{ fontSize: 12, fontWeight: 700, color: '#8a6d00', lineHeight: 1.3, minWidth: 0 }}
                >
                  {currentStore?.name}
                </Typography>
                <ArrowDropDownIcon sx={{ fontSize: 16, color: '#8a6d00', flexShrink: 0 }} />
              </Box>
            )}
          </ButtonBase>

          {/* Mobile-only inline goal tracker for at-a-glance progress */}
          <Box sx={{ flex: 1, display: { xs: 'flex', sm: 'none' }, minWidth: 0, alignItems: 'center' }}>
            <BundtiniTracker compact />
          </Box>

          {/* Desktop spacer */}
          <Box sx={{ flex: 1, display: { xs: 'none', sm: 'block' } }} />

          {/* Offline / sync status — visible on every screen */}
          <OfflineIndicator />

          {/* Avatar menu (admin, store switch, logout) on every screen */}
          <UserMenu currentStore={currentStore} hasMultipleStores={hasMultipleStores} />
        </Toolbar>
      </AppBar>

      {/* Desktop sidebar */}
      <Box component="nav" sx={{ width: { sm: drawerWidth }, flexShrink: { sm: 0 } }}>
        <Drawer
          variant="permanent"
          sx={{
            display: { xs: 'none', sm: 'block' },
            '& .MuiDrawer-paper': {
              boxSizing: 'border-box',
              width: drawerWidth,
              backgroundColor: '#f5f5f5',
              borderRight: 'none',
              overflow: 'hidden',
            },
          }}
          open
        >
          {desktopDrawer}
        </Drawer>
      </Box>

      <Box
        component="main"
        sx={{
          flexGrow: 1,
          p: { xs: 1.5, sm: 3 },
          width: { sm: `calc(100% - ${drawerWidth}px)` },
          bgcolor: 'background.default',
          minHeight: '100vh',
          overflowX: 'hidden',
          // Reserve space under content so the floating bottom nav never
          // covers anything — but only when the nav is actually visible.
          pb: {
            xs:
              permissions.currentStoreId && location.pathname !== '/select-store'
                ? `calc(${bottomNavHeight}px + env(safe-area-inset-bottom) + 24px)`
                : 2,
            sm: 3,
          },
        }}
      >
        <Toolbar />
        {isStoreArchived(currentStore) && (
          <Alert severity="info" sx={{ mb: 2 }} action={
            <Button color="inherit" size="small" onClick={() => navigate('/stores')}>
              Archived stores
            </Button>
          }>
            {currentStore?.name} is archived. You can look through contacts, businesses, and past visits. Nothing can be added or changed.
          </Alert>
        )}
        {currentStore?.statusMessage && !isStoreArchived(currentStore) && (
          <Alert
            severity={isStoreLocked(currentStore) ? 'warning' : 'info'}
            sx={{ mb: 2 }}
            action={(isAdmin() || isOrgAdminFn()) ? (
              <Button color="inherit" size="small" onClick={() => navigate('/stores')}>
                {isStoreLocked(currentStore) ? 'Turn back on' : 'Keep open'}
              </Button>
            ) : undefined}
          >
            {currentStore.statusMessage}
          </Alert>
        )}
        {/* Persistent, sticky no-signal banner directly under the AppBar.
            The pill in the top bar is easy to miss on a busy page; this
            ribbon is unmissable and tells marketers exactly what's degraded. */}
        <OfflineBanner />
        {/* A demo store isn't billed, so it shows the demo banner instead of the trial or payment one. */}
        {!isStorePicker && isDemoStore && <DemoBanner />}
        {!isStorePicker && !isDemoStore && (
          <BillingAccessGate
            access={currentOrg?.access}
            orgId={currentOrg?.id}
            orgName={currentOrg?.name}
            canPay={!!currentOrg?.isAdmin}
            isGlobalAdmin={isAdmin()}
            storeCount={currentOrg?.stores.filter((store) => !store.isDemo).length || 1}
            canSwitch={permissions.organizations.length > 1}
          />
        )}
        {orgLocked ? null : children}
      </Box>

      {/* Mobile bottom navigation + center "+" — hidden when the user hasn't
          picked a store yet, since tab destinations and quick-add all depend
          on currentStoreId being set. */}
      {permissions.currentStoreId && location.pathname !== '/select-store' && (
        <>
          <MobileBottomNav onQuickAdd={() => { if (!isStoreLocked(currentStore) && !isStoreArchived(currentStore)) setQuickAddOpen(true); }} />
          <QuickAddDialog open={quickAddOpen} onClose={() => setQuickAddOpen(false)} />
        </>
      )}
    </Box>
  );
}
