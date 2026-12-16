import { createHmac } from "crypto";
import type { StackContext } from "./context";

/**
 * The key of the SITE COOKIE (lib/auth-lambda/site-cookie.js): derived from the
 * app-content origin secret, which every pod behind the edge already has, so
 * that a site signs in on its own pod and is checked by the one edge. Nothing
 * to configure; no origin secret, no key, no cookie.
 */
const derive = (secret: string | undefined): string | undefined =>
  secret ? createHmac("sha256", secret).update("site-session-v1").digest("base64url") : undefined;

/** What the edge accepts: the current key, and the previous one while the origin secret rotates. */
export const acceptedSiteSessionKeys = (ctx: StackContext): string[] =>
  [siteSessionKey(ctx), derive(ctx.appContentOriginSecretPrevious)].filter((k): k is string => !!k);

/** What the auth Lambda signs with. */
export const siteSessionKey = (ctx: StackContext): string | undefined => derive(ctx.appContentOriginSecret);
