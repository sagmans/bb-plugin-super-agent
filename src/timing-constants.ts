/**
 * Retry limits, backoff parameters, debounce windows, and lock/restore
 * timeouts shared across worker lifecycle coordination and notice delivery.
 */

export const ARCHIVE_UNDO_GRACE_MS = 30_000;
export const WAITING_WORKER_GRACE_MS = 60_000;
export const WAITING_WORKER_RECHECK_MS = 600_000;
export const WAITING_WORKER_MAX_WAIT_MS = 7_200_000;
export const NOTICE_SEND_ATTEMPTS = 3;
export const NOTICE_RETRY_BASE_MS = 1000;
export const BACKOFF_FACTOR = 2;
export const BACKOFF_JITTER_SHARE = 0.5;
export const WORKER_LOCK_WAIT_MS = 120_000;
export const WORKSPACE_RESTORE_TIMEOUT_MS = 60_000;
