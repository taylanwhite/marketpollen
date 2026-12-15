import { useState, MouseEvent } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { hasUnsavedVisit } from '../utils/visitDraft';
import { useOffline } from '../contexts/OfflineContext';
import type { OutboxEntry } from '../utils/idb';
import {
  Box,
  Chip,
  Tooltip,
  IconButton,
  Popover,
  Typography,
  List,
  ListItem,
  ListItemText,
  Button,
  Divider,
  Alert,
} from '@mui/material';
import {
  CloudOff as CloudOffIcon,
  CloudSync as CloudSyncIcon,
  CloudDone as CloudDoneIcon,
  Refresh as RefreshIcon,
} from '@mui/icons-material';

function describeEntry(method: string, url: string, label?: string): string {
  if (label) return label;
  const path = url.replace(/^https?:\/\/[^/]+/, '').replace(/\?.*$/, '');
  return `${method} ${path}`;
}

/** Time today, or date and time for an older save (they can wait days). */
function describeWhen(ms: number): string {
  const when = new Date(ms);
  const time = when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (when.toDateString() === new Date().toDateString()) return time;
  return `${when.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
}

function describeStatus(entry: OutboxEntry): string {
  const saved = `saved ${describeWhen(entry.createdAt)}`;
  if (entry.manualRetry) return `Needs review: ${entry.lastError} · ${saved}`;
  if (entry.lastError) return `Not sent: ${entry.lastError} · tried ${entry.attempts}× · ${saved}`;
  if (entry.attempts > 0) return `Tried ${entry.attempts}× · ${saved}`;
  return `Waiting · ${saved}`;
}

/**
 * Always-visible online/offline status pill plus a "pending sync" badge.
 * Tap to see a list of queued operations and a manual retry.
 */
export function OfflineIndicator() {
  const { userId } = useAuth();
  const { isOnline, pendingCount, lastError, retry, pending: all, signInProblem } = useOffline();
  const pending = all.filter(e => e.userId === userId && !!userId);
  const other = all.filter(e => e.userId && e.userId !== userId).length;
  const unknown = all.filter(e => !e.userId).length;
  const needsLogin = signInProblem && pending.length > 0;
  const [retrying, setRetrying] = useState(false);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);

  const open = Boolean(anchor);

  const handleOpen = (e: MouseEvent<HTMLElement>) => setAnchor(e.currentTarget);
  const handleClose = () => setAnchor(null);

  const handleRetry = async () => {
    setRetrying(true);
    try {
      await retry();
    } finally {
      setRetrying(false);
    }
  };

  // Saves put aside after failing: still on this phone, retried now and then.
  const notSent = pending.filter((entry) => entry.lastError);
  const needsAttention = pendingCount > 0 && (needsLogin || notSent.length > 0 || other > 0 || unknown > 0);

  // Four states:
  //  - Online + 0 pending → tiny green dot, optional (return null to hide)
  //  - Online + N pending → blue "Syncing N"
  //  - Online + some changes need attention → red "N not sent"
  //  - Offline → amber "Offline" (with N pending if any)
  let pill: React.ReactNode = null;
  if (!isOnline) {
    pill = (
      <Chip
        icon={<CloudOffIcon sx={{ fontSize: 16 }} />}
        label={pendingCount > 0 ? `Offline · ${pendingCount} waiting` : 'Offline'}
        size="small"
        onClick={handleOpen}
        sx={{
          bgcolor: 'rgba(245, 200, 66, 0.25)',
          color: '#7a5a00',
          fontWeight: 600,
          border: '1px solid rgba(245, 200, 66, 0.6)',
          '& .MuiChip-icon': { color: '#7a5a00' },
          cursor: 'pointer',
        }}
      />
    );
  } else if (needsAttention) {
    pill = (
      <Chip
        icon={<CloudOffIcon sx={{ fontSize: 16 }} />}
        label={needsLogin ? 'Sign in' : `${pendingCount} not sent`}
        size="small"
        onClick={handleOpen}
        sx={{
          bgcolor: 'rgba(211, 47, 47, 0.1)',
          color: '#b71c1c',
          fontWeight: 600,
          border: '1px solid rgba(211, 47, 47, 0.4)',
          '& .MuiChip-icon': { color: '#b71c1c' },
          cursor: 'pointer',
        }}
      />
    );
  } else if (pendingCount > 0) {
    pill = (
      <Chip
        icon={<CloudSyncIcon sx={{ fontSize: 16 }} />}
        label={`Syncing ${pendingCount}`}
        size="small"
        onClick={handleOpen}
        sx={{
          bgcolor: 'rgba(33, 150, 243, 0.15)',
          color: '#0d47a1',
          fontWeight: 600,
          border: '1px solid rgba(33, 150, 243, 0.4)',
          '& .MuiChip-icon': { color: '#0d47a1' },
          cursor: 'pointer',
        }}
      />
    );
  }

  if (!pill) {
    // Everything's fine. Hide the idle check on phones — it just crowds the
    // header next to the goal tracker. Desktop keeps the peekable icon.
    return (
      <Box sx={{ display: { xs: 'none', sm: 'inline-flex' } }}>
        <Tooltip title="All changes saved">
          <IconButton size="small" onClick={handleOpen} sx={{ color: '#4caf50' }} aria-label="Sync status">
            <CloudDoneIcon fontSize="small" />
          </IconButton>
        </Tooltip>
      </Box>
    );
  }

  return (
    <>
      {pill}
      <Popover
        open={open}
        anchorEl={anchor}
        onClose={handleClose}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
        transformOrigin={{ vertical: 'top', horizontal: 'right' }}
        slotProps={{
          paper: {
            sx: { width: 'min(360px, calc(100vw - 32px))', borderRadius: 2, overflowWrap: 'anywhere' },
          },
        }}
      >
        <Box sx={{ p: 2 }}>
          <Typography variant="subtitle2" sx={{ fontWeight: 700, mb: 1 }}>
            {!isOnline ? "You're offline" : needsLogin ? 'Sync paused' : needsAttention ? 'Unsent changes' : 'Syncing changes'}
          </Typography>
          {needsLogin && isOnline && (
            <Alert severity="warning" sx={{ mb: 1.5 }}>
              We couldn’t confirm your sign-in. Finish any open form, then reload and sign in with the same account.
              <Button variant="outlined" color="inherit" sx={{ mt: 1, display: 'block' }}
                disabled={hasUnsavedVisit()} onClick={() => window.location.reload()}>
                Reload
              </Button>
            </Alert>
          )}
          {other > 0 && (
            <Alert severity="info" sx={{ mb: 1.5 }}>
              {other} {other === 1 ? 'change belongs' : 'changes belong'} to another account. Return to the original account on this device to sync.
            </Alert>
          )}
          {unknown > 0 && (
            <Alert severity="warning" sx={{ mb: 1.5 }}>
              We can’t confirm who saved {unknown} older {unknown === 1 ? 'change' : 'changes'}. Contact support before re-entering anything.
            </Alert>
          )}
          {pending.length > 0 && (
            <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
              {!isOnline ? 'Your changes will sync when service returns.'
                : notSent.length ? 'Check the messages below. Related changes wait until the earlier save succeeds.'
                : 'Changes are saved on this device until the server confirms them.'}
            </Typography>
          )}
          {lastError && !needsLogin && !notSent.length && (
            <Alert severity="warning" sx={{ mb: 1.5 }}>{lastError}</Alert>
          )}
          {pending.length > 0 && (
            <>
              <Box sx={{ display: 'flex', justifyContent: 'flex-end' }}>
                <Button variant="outlined" color="inherit" sx={{ minHeight: 44 }}
                  startIcon={<RefreshIcon fontSize="small" />} onClick={handleRetry}
                  disabled={!isOnline || retrying}>
                  {retrying ? 'Retrying…' : 'Retry now'}
                </Button>
              </Box>
              <Divider sx={{ my: 1 }} />
              <List dense disablePadding sx={{ maxHeight: '38dvh', overflowY: 'auto' }}>
                {[...notSent, ...pending.filter(e => !e.lastError)].map((entry) => (
                  <ListItem key={entry.id} disableGutters>
                    <ListItemText
                      primary={describeEntry(entry.method, entry.url, entry.label)}
                      secondary={describeStatus(entry)}
                      primaryTypographyProps={{ variant: 'body2', sx: { fontWeight: 500 } }}
                      secondaryTypographyProps={{
                        variant: 'caption',
                        sx: entry.lastError ? { color: '#a52222', overflowWrap: 'anywhere' } : undefined,
                      }}
                    />
                  </ListItem>
                ))}
              </List>
            </>
          )}
        </Box>
      </Popover>
    </>
  );
}
