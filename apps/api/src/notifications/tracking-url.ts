/** Public tracking page URL for a signed link token (`TrackingLinkService.linkForOrg`). One trailing `/` on the origin is dropped. */
export function trackingUrl(webOrigin: string, token: string): string {
  const origin = webOrigin.endsWith("/") ? webOrigin.slice(0, -1) : webOrigin;
  return `${origin}/t/${token}`;
}
