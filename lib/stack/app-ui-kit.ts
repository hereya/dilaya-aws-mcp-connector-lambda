import * as cdk from "aws-cdk-lib/core";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as iam from "aws-cdk-lib/aws-iam";
import type { StackContext } from "./context";
import { GUARD_LINES } from "./app-ui-frame";

/**
 * The App UI origin's shared, LIVE « kit » channel (on with appUiFrame=true).
 *
 * Bundles are immutable (`/<org>/<app>/<hash>/…`, cached a year). The kit is
 * the opposite: ONE stylesheet + ONE script every bundle links as
 * `./kit/1/dilaya.css` / `./kit/1/dilaya.js`, updated in place by the
 * connector, for every app at once. So:
 *
 *   - behaviour `/*\/kit/1/*` (CloudFront `*` matches any characters,
 *     `/` included; listed before the default, which always comes last);
 *   - a viewer-request function: the default's path guard first, then
 *     `/<org>/<app>/<hash>/kit/1/<file>` → `/_kit/1/<file>` for `dilaya.css`
 *     and `dilaya.js`, and for the screens every record shares, `fiche.css` and
 *     `fiche-<word>.js`, ONLY (anything else → 404). The origin path `/_appui`
 *     makes that S3 key `_appui/_kit/1/<file>`. The cache key is built from
 *     the REWRITTEN uri: every app shares one cached object;
 *   - a cache policy that honours the origin's Cache-Control (min 0). The
 *     connector writes `Cache-Control: public, max-age=300, s-maxage=31536000`:
 *     CloudFront takes s-maxage over max-age (capped by max TTL = 1 year),
 *     browsers take max-age (revalidate every 5 min). No header → 1 day;
 *   - the connector may invalidate THIS distribution (`/_kit/1/*`) after it
 *     writes a new kit: `cloudfront:CreateInvalidation` on its ARN only, and
 *     its id in the env as APP_UI_DIST_ID (short: 4 KB env cap).
 */
export const KIT_PATTERN = "/*/kit/1/*";
/** The names served from the channel (a regular expression's source): the kit, and the records' shared screens. */
export const KIT_FILES = "dilaya\\.css|dilaya\\.js|fiche\\.css|fiche-[a-z]+\\.js";

/** The kit function's source (built on call: GUARD_LINES comes from a module that imports this one). */
export function kitFunctionCode(): string {
  return [
    "function handler(event) {",
    ...GUARD_LINES,
    `  var m = /^\\/[^\\/]+\\/[^\\/]+\\/[^\\/]+\\/kit\\/1\\/(${KIT_FILES})$/.exec(u);`,
    "  if (!m) {",
    "    return { statusCode: 404, statusDescription: 'Not Found' };",
    "  }",
    "  event.request.uri = '/_kit/1/' + m[1];",
    "  return event.request;",
    "}",
  ].join("\n");
}

export interface KitInput {
  distribution: cloudfront.Distribution;
  origin: cloudfront.IOrigin;
  headers: cloudfront.IResponseHeadersPolicy;
}

export function addAppUiKitChannel(stack: cdk.Stack, ctx: StackContext, input: KitInput): void {
  const cachePolicy = new cloudfront.CachePolicy(stack, "AppUiKitCachePolicy", {
    comment: "App UI kit: shared live channel, origin Cache-Control (s-maxage) honoured",
    minTtl: cdk.Duration.seconds(0),
    defaultTtl: cdk.Duration.days(1),
    maxTtl: cdk.Duration.days(365),
    cookieBehavior: cloudfront.CacheCookieBehavior.none(),
    queryStringBehavior: cloudfront.CacheQueryStringBehavior.none(),
    headerBehavior: cloudfront.CacheHeaderBehavior.none(),
    enableAcceptEncodingGzip: true,
    enableAcceptEncodingBrotli: true,
  });
  const fn = new cloudfront.Function(stack, "AppUiKitRewrite", {
    comment: "App UI kit: path guard, then <org>/<app>/<hash>/kit/1/<file> -> /_kit/1/<file>",
    runtime: cloudfront.FunctionRuntime.JS_2_0,
    code: cloudfront.FunctionCode.fromInline(kitFunctionCode()),
  });
  input.distribution.addBehavior(KIT_PATTERN, input.origin, {
    viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
    allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
    cachedMethods: cloudfront.CachedMethods.CACHE_GET_HEAD,
    cachePolicy,
    responseHeadersPolicy: input.headers,
    functionAssociations: [{ function: fn, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
  });

  const distributionId = input.distribution.distributionId;
  ctx.fn.addToRolePolicy(
    new iam.PolicyStatement({
      sid: "AppUiKitInvalidate",
      actions: ["cloudfront:CreateInvalidation"],
      resources: [`arn:aws:cloudfront::${stack.account}:distribution/${distributionId}`],
    })
  );
  ctx.fn.addEnvironment("APP_UI_DIST_ID", distributionId);
  new cdk.CfnOutput(stack, "AppUiDistributionId", { value: distributionId });
}
