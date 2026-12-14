import { useState, MouseEvent } from 'react';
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
  if (entry.lastError) return `Not sent: ${entry.lastError} · tried ${entry.attempts}× · ${saved}`;
  if (entry.attempts > 0) return `Tried ${entry.attempts}× · ${saved}`;
  return `Waiting · ${saved}`;
}

/**
 * Always-visible online/offline status pill plus a "pending sync" badge.
 * Tap to see a list of queued operations and a manual retry.
 */
export function OfflineIndicator() {
  const { isOnline, pendingCount, lastError, retry, pending } = useOffline();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);

  const open = Boolean(anchor);

  const handleOpen = (e: MouseEvent<HTMLElement>) => setAnchor(e.currentTarget);
  const handleClose = () => setAnchor(null);

  const handleRetry = async () => {
    await retry();
  };

  // Saves put aside after failing: still on this phone, retried now and then.
  const notSent = pending.filter((entry) => entry.lastError);
  const allNotSent = pendingCount > 0 && notSent.length >= pendingCount;

  // Four states:
  //  - Online + 0 pending → tiny green dot, optional (return null to hide)
  //  - Online + N pending → blue "Syncing N"
  //  - Online + every pending one put aside → red "N not sent"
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
  } else if (allNotSent) {
    pill = (
      <Chip
        icon={<CloudOffIcon sx={{ fontSize: 16 }} />}
        label={`${pendingCount} not sent`}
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
            sx: { mt: 1, minWidth: 280, maxWidth: 360, borderRadius: 2 },
          },
        }}
      >
        <Box sx={{ p: 2 }}>
          <Typography variant="subtitle2" sx={{ fontWeight: 700, mb: 1 }}>
            {!isOnline ? "You're offline" : allNotSent ? "Some changes didn't send" : 'Syncing changes'}
          </Typography>
          {/* With every change put aside nothing is sending; the warning below says what's going on. */}
          {(!isOnline || !allNotSent) && (
            <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
              {!isOnline
                ? "Your work is being saved on this device. It will sync automatically when you're back online."
                : "We're sending your saved work to the server. Nothing has been lost."}
            </Typography>
          )}
          {notSent.length > 0 && (
            <Alert severity="warning" sx={{ mb: 1.5 }}>
              {notSent.length === 1
                ? "1 change didn't send. It's saved on this phone and we'll keep trying. Don't sign out until it's sent: signing out erases it."
                : `${notSent.length} changes didn't send. They're saved on this phone and we'll keep trying. Don't sign out until they're sent: signing out erases them.`}
            </Alert>
          )}

          {lastError && (
            <Alert severity="warning" sx={{ mb: 1.5 }}>
              Last attempt: {lastError}
            </Alert>
          )}

          {pending.length > 0 ? (
            <>
              {/* Above the list so it shows without scrolling on a phone. */}
              <Box sx={{ display: 'flex', justifyContent: 'flex-end' }}>
                <Button
                  size="small"
                  startIcon={<RefreshIcon fontSize="small" />}
                  onClick={handleRetry}
                  disabled={!isOnline}
                >
                  Retry now
                </Button>
              </Box>
              <Divider sx={{ my: 1 }} />
              <List dense disablePadding>
                {pending.slice(0, 8).map((entry) => (
                  <ListItem key={entry.id} disableGutters>
                    <ListItemText
                      primary={describeEntry(entry.method, entry.url, entry.label)}
                      secondary={describeStatus(entry)}
                      primaryTypographyProps={{ variant: 'body2', sx: { fontWeight: 500 } }}
                      secondaryTypographyProps={{
                        variant: 'caption',
                        sx: entry.lastError ? { color: 'error.main', overflowWrap: 'anywhere' } : undefined,
                      }}
                    />
                  </ListItem>
                ))}
                {pending.length > 8 && (
                  <Typography variant="caption" color="text.secondary" sx={{ pl: 0 }}>
                    + {pending.length - 8} more
                  </Typography>
                )}
              </List>
            </>
          ) : (
            <Typography variant="body2" color="text.secondary">
              Nothing pending.
            </Typography>
          )}
        </Box>
      </Popover>
    </>
  );
}
