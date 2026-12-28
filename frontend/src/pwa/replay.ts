// These paths use a server-side idempotency contract.
const id = '[^/]+';
const replayablePosts = new RegExp(
  `^/(requests|tasks|counterparties|contacts|calls|files|certificates/batch|requests/${id}/(history/comments|approvals)|counterparties/${id}/contacts|(workflow-)?approvals/${id}/decision|allocations/${id}/transfer|payments/${id}/confirm|proposals/${id}/emails|chats/${id}/messages|notifications/(read-all|${id}/read)|ai/customs|ai/customs/import|ai/customs/${id}/(command|rows|rows/${id})|ai/quotes|ai/requests/${id}/quotes)$`,
);
const replayableEdits = new RegExp(`^/(requests|tasks|counterparties|contacts|calls)/${id}$`);

export function supportsPwaReplay(path: string, method: string) {
  if (method === 'POST') return replayablePosts.test(path);
  return method === 'PATCH' && replayableEdits.test(path);
}
