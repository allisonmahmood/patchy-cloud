/** Policy shared by the hosted shell and local patch runtime; no server dependencies. */
import { SWITCHER_RELAY_SOURCE } from "@patchy/core/html";

export const PATCH_ROBOTS_TAG = "noindex";
export const NO_REFERRER_POLICY = "no-referrer";
export const PATCH_PERMISSIONS_POLICY = "camera=(), microphone=(), geolocation=()";
export const NO_STORE_CACHE_CONTROL = "no-store";
export const PUBLIC_PATCH_CACHE_CONTROL = "public, max-age=60";
export const PRIVATE_PATCH_CACHE_CONTROL = "private, no-store";

/** A top-level notice's policy, given the script sources it admits and any directives beyond. */
const noticePolicy = (scripts: string, more: ReadonlyArray<string> = []) =>
  [
    "default-src 'none'",
    `script-src ${scripts}`,
    // The app's stylesheet, by its digest URL.
    "style-src 'self' 'unsafe-inline'",
    "img-src https: data:",
    // The app's fonts, which a notice draws in like every first-party page.
    "font-src 'self'",
    ...more,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'"
  ].join("; ");

/**
 * Patchy's own notices in place of a patch or at an address nothing answers, as anyone but their
 * active signed-in viewer gets them: no script but the switcher relay, no frames, no forms.
 */
export const NOTICE_SECURITY_POLICY = noticePolicy(SWITCHER_RELAY_SOURCE);

/**
 * A top-level notice for an active signed-in viewer, which loads their switcher and the session's
 * scripts from Patchy's own origin and asks it for their list. Clerk keeps the session fresh from
 * a blob worker, so its sources join `'self'` along with the worker allowance.
 */
export function noticeContentSecurityPolicy(frontendApiHost?: string): string {
  const own = frontendApiHost === undefined ? "'self'" : `'self' https://${frontendApiHost}`;
  return noticePolicy(`${own} ${SWITCHER_RELAY_SOURCE}`, [
    `connect-src ${own}`,
    ...(frontendApiHost === undefined ? [] : ["worker-src blob:"])
  ]);
}

/**
 * A patch's document in its frame. Both the HTTP policy and iframe sandbox must grant a capability.
 * Its own inline script runs, so the switcher relay Serving puts ahead of it needs no hash; a hash
 * here would switch `'unsafe-inline'` off.
 */
export const CONTENT_SECURITY_POLICY = [
  "sandbox allow-scripts allow-modals",
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src blob: data:",
  "font-src blob: data:",
  "media-src blob: data:",
  "connect-src 'none'",
  "frame-ancestors 'self'"
].join("; ");

/**
 * The shell around the frame. frame-src is egress containment even for script-initiated child
 * navigation. Its one inline script is the switcher relay, admitted by hash.
 */
export const SHELL_SECURITY_POLICY = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  // The tab's icon is an inline data: URL.
  "img-src data:",
  "frame-src 'self'",
  `script-src 'self' ${SWITCHER_RELAY_SOURCE}`,
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'"
].join("; ");

/**
 * Clerk keeps the session cookie fresh from a blob worker wherever the shell loads it. Its sources
 * join `'self'` at the head of the shell's script and connect sources.
 */
export function shellContentSecurityPolicy(frontendApiHost?: string): string {
  if (frontendApiHost === undefined) return SHELL_SECURITY_POLICY;
  const sources = `https://${frontendApiHost}`;
  return `${SHELL_SECURITY_POLICY.replace(
    "script-src 'self'",
    `script-src 'self' ${sources}`
  ).replace("connect-src 'self'", `connect-src 'self' ${sources}`)}; worker-src blob:`;
}
