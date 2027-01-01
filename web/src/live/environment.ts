export interface Environment { readonly isSecureContext: boolean; readonly crossOriginIsolated: boolean; readonly hasHid: boolean }

export function environmentProblems(e: Environment): string[] {
  const p: string[] = [];
  if (!e.isSecureContext) p.push('Not a secure context: open the page on localhost or HTTPS.');
  if (!e.crossOriginIsolated) p.push('Not cross-origin isolated: the server must send COOP same-origin and COEP require-corp.');
  if (!e.hasHid) p.push('WebHID is missing: use desktop Chrome or Chromium.');
  return p;
}
