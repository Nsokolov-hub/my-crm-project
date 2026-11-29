const LOCK_KEY = 'crm:logout-pending';
const SIGNAL_KEY = 'crm:session-changed';
let blocked = false;

export function isLogoutPending() {
  try {
    return localStorage.getItem(LOCK_KEY) === '1' || blocked;
  } catch {
    return blocked;
  }
}

export function setLogoutPending(value: boolean) {
  blocked = value;
  channel?.postMessage(value ? 'locked' : 'unlocked');
  try {
    if (value) localStorage.setItem(LOCK_KEY, '1');
    else localStorage.removeItem(LOCK_KEY);
  } catch {
    // The current window stays blocked until the server confirms the logout.
  }
}

let channel: BroadcastChannel | undefined;
try {
  if (typeof BroadcastChannel !== 'undefined') channel = new BroadcastChannel(SIGNAL_KEY);
} catch {
  // A storage event carries the signal on browsers that disable BroadcastChannel.
}

export function notifySessionChange() {
  if (channel) {
    channel.postMessage('changed');
    return;
  }
  try {
    localStorage.setItem(SIGNAL_KEY, `${Date.now()}-${Math.random()}`);
  } catch {
    // A sandboxed partition can handle its own session without cross-window signals.
  }
}

export function watchSessionChange(onChange: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key === LOCK_KEY && !channel) {
      blocked = event.newValue === '1';
      onChange();
    } else if (event.key === SIGNAL_KEY) {
      onChange();
    }
  };
  const message = (event: MessageEvent) => {
    if (event.data === 'locked' || event.data === 'unlocked') {
      blocked = event.data === 'locked';
      onChange();
    } else if (event.data === 'changed') {
      onChange();
    }
  };
  window.addEventListener('storage', storage);
  channel?.addEventListener('message', message);
  return () => {
    window.removeEventListener('storage', storage);
    channel?.removeEventListener('message', message);
  };
}

export function withSessionChange<T>(callback: () => Promise<T>) {
  return navigator.locks ? navigator.locks.request(SIGNAL_KEY, callback) : callback();
}
