import * as cdk from "aws-cdk-lib/core";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";

/**
 * The App UI origin's response headers (app-ui-frame.ts). The CSP is the
 * security boundary of an AI-written bundle; every directive is deliberate:
 *   - script-src 'self' — no inline script, no eval, no third-party code;
 *   - connect-src 'none', frame-src/worker-src/object-src 'none' — no network
 *     reach from the bundle: it talks to the console over a MessageChannel only;
 *   - img-src adds the files host (presigned file links), when one is set;
 *   - media-src (a video, a sound) is the files host ALONE, narrower than img-src: a bundle
 *     cannot carry such a file and the player needs neither data: nor blob:; 'none' without a host;
 *   - form-action/base-uri 'none'; frame-ancestors = the console origin only;
 *   - `sandbox allow-scripts allow-forms allow-modals` — the document is sandboxed even when
 *     opened top-level, outside the console's iframe (opaque origin either way).
 *     allow-modals (07/12) lets a screen call window.print() (« Imprimer »); it also
 *     unlocks alert/confirm/prompt — no new data path (no network, no same-origin),
 *     and the kit never uses them. The console's iframe carries the same flags.
 * Access-Control-Allow-Origin: * is what lets a sandboxed (Origin: null)
 * document load its own `type="module"` scripts, which are CORS requests; the
 * bundles hold no secret, credentials are never allowed.
 */
export interface AppUiHeaderInput {
  consoleOrigin: string;
  filesHost: string | undefined;
}

export function appUiCsp(input: AppUiHeaderInput): string {
  const img = ["'self'", "data:", "blob:", ...(input.filesHost ? [`https://${input.filesHost}`] : [])].join(" ");
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    `img-src ${img}`,
    `media-src ${input.filesHost ? `https://${input.filesHost}` : "'none'"}`,
    "font-src 'self' data:",
    "connect-src 'none'",
    "frame-src 'none'",
    "worker-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    `frame-ancestors ${input.consoleOrigin}`,
    "sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox",
  ].join("; ");
}

/**
 * Every powerful feature denied, to every origin, but one: full screen, for this document alone (a video's
 * player). It also needs the console's `<iframe allow="fullscreen *">` and a press of the person.
 */
export const PERMISSIONS_POLICY = [
  "accelerometer", "ambient-light-sensor", "autoplay", "bluetooth", "camera", "display-capture",
  "encrypted-media", "geolocation", "gyroscope", "hid", "identity-credentials-get",
  "idle-detection", "magnetometer", "microphone", "midi", "payment", "picture-in-picture",
  "publickey-credentials-create", "publickey-credentials-get", "screen-wake-lock", "serial",
  "storage-access", "usb", "web-share", "xr-spatial-tracking",
].map((f) => `${f}=()`).concat("fullscreen=(self)").join(", ");

export function appUiResponseHeaders(stack: cdk.Stack, input: AppUiHeaderInput): cloudfront.ResponseHeadersPolicy {
  return new cloudfront.ResponseHeadersPolicy(stack, "AppUiHeadersPolicy", {
    comment: "App UI sandbox origin: strict CSP, no referrer, no features but full screen",
    securityHeadersBehavior: {
      contentSecurityPolicy: { contentSecurityPolicy: appUiCsp(input), override: true },
      contentTypeOptions: { override: true },
      referrerPolicy: { referrerPolicy: cloudfront.HeadersReferrerPolicy.NO_REFERRER, override: true },
      strictTransportSecurity: { accessControlMaxAge: cdk.Duration.days(365), includeSubdomains: false, override: true },
    },
    corsBehavior: {
      accessControlAllowOrigins: ["*"],
      accessControlAllowMethods: ["GET", "HEAD"],
      accessControlAllowHeaders: ["*"],
      accessControlAllowCredentials: false,
      originOverride: true,
    },
    customHeadersBehavior: {
      customHeaders: [{ header: "Permissions-Policy", value: PERMISSIONS_POLICY, override: true }],
    },
  });
}
