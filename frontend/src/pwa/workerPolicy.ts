export const VERSION_CACHE_PREFIX = 'reaktiv-crm-precache-';
export const versionedAsset = /^\/?assets\/.*-[\w-]{8}\.[a-z0-9]+$/;

// Mirrors the navigation allowlist in nginx.conf and the routes in App.tsx.
const collectionPath =
  /^\/(clients|contacts|calls|tasks|requests|site-requests|catalog|stock-catalog|certificates|documents|payments|approvals|payment-calendar|supplier-orders|supplier-quotes|ai-chat|customs-descriptions|assistant-access|restrictions|employee-absences|waves|analytics|chats|notifications|settings|guide)\/?$/i;
const detailPath = /^\/(requests|analytics)\/[\w-]+\/?$/i;

export function isSpaPath(pathname: string) {
  return pathname === '/' || collectionPath.test(pathname) || detailPath.test(pathname);
}
