/** Public tracking page URL for a signed link token (`TrackingLinkService.linkForOrg`). */
export function trackingUrl(webOrigin: string, token: string): string {
  return `${webOrigin}/t/${token}`;
}
