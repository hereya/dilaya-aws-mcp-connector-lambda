// ---------------------------------------------------------------------------
// FRONT DOOR (t_app_routing_o1, option C, 23/09/2026).
//
// Until now every app backend cost the shared HTTP API one integration and two
// routes (+ an auth route, ×2 with staging): linear in apps, capped at 1 000
// routes — ~300 backends, nowhere near 10 000 orgs. The fixed replacement is
// five STATIC routes
//   ANY /o/{orgId}/{app}/site          ANY /o/{orgId}/{app}/site/{proxy+}
//   ANY /o/{orgId}/{app}/site-stg      ANY /o/{orgId}/{app}/site-stg/{proxy+}
//   ANY /o/{orgId}/{app}/auth/{proxy+}
// integrated to THIS function, which is also the frontend authorizer. It runs
// the authorizer's own decision (origin lock, request counter, monthly cap,
// rate guard, platform-closed sites, identity) exactly as before, then invokes
// the app's Lambda — or the shared auth Lambda — itself. Still two Lambdas per
// request, as today: the gatekeeper became the router, nothing was added.
//
// The forwarded event is rebuilt in the shape the per-app routes produced
// (literal routeKey, `pathParameters.proxy`, `requestContext.authorizer.lambda`
// = the authorizer's context), so a handler reading the raw event sees no
// difference. The legacy literal routes keep winning while they exist (API
// Gateway prefers the most specific match), so deploying this changes nothing
// until the connector stops creating them.
// ---------------------------------------------------------------------------
"use strict";

const { busyReply, stoppedReply } = require("./busy-page.js");

const TARGET_RE = /^\/o\/([^/]+)\/([^/]+)\/(site-stg|site|auth)(\/.*)?$/;
const FRONT_DOOR_ROUTE_KEYS = new Set([
  "ANY /o/{orgId}/{app}/site",
  "ANY /o/{orgId}/{app}/site/{proxy+}",
  "ANY /o/{orgId}/{app}/site-stg",
  "ANY /o/{orgId}/{app}/site-stg/{proxy+}",
  "ANY /o/{orgId}/{app}/auth/{proxy+}",
]);
const JSON_HEADERS = { "content-type": "application/json" };

// API Gateway's own wording for the answers it used to give itself.
const reply = (statusCode, message) => ({
  statusCode,
  headers: JSON_HEADERS,
  body: JSON.stringify({ message }),
});
const FORBIDDEN = () => reply(403, "Forbidden");
const NOT_FOUND = () => reply(404, "Not Found");
const APP_FAILED = () => reply(502, "Internal Server Error");
const APP_BUSY = () => reply(503, "Service Unavailable");
const APP_TOO_SLOW = () => reply(504, "Gateway Timeout");

// How long the whole front-door request may take before we stop waiting for
// the app (t_front_door_app_timeout, 24/09). API Gateway cuts at 30 s and so
// does this function's own timeout: an app slower than that used to kill the
// sandbox mid-invoke — no log line naming the app, Errors=1 on the authorizer
// (its alarm then counts a tenant's slowness), a mute 503 for the visitor. So
// we give up first, answer a 504 and say which app it was. The app's own
// invocation keeps running to its end: a synchronous Lambda invoke cannot be
// cancelled from the caller's side.
const APP_DEADLINE_MS = 28_000;

/**
 * A front-door event is an INTEGRATION event on one of the static generic
 * routes (its route key still names `{orgId}`). Everything else — an
 * authorizer REQUEST event on a legacy literal route — is the authorizer's.
 */
function isFrontDoorEvent(event) {
  if (!event || event.type === "REQUEST" || event.routeArn) return false;
  const key = event.routeKey || event.requestContext?.routeKey || "";
  return FRONT_DOOR_ROUTE_KEYS.has(key);
}

/**
 * Which function a path targets, before any lookup. Null = no route would
 * have matched under the per-app scheme (404).
 */
function parseTarget(rawPath) {
  const m = (rawPath || "").match(TARGET_RE);
  if (!m) return null;
  const [, orgSeg, appSeg, kind, rest] = m;
  const proxy = rest ? rest.slice(1) : undefined;
  // The auth tree was only ever `/auth/{proxy+}`: no root route.
  if (kind === "auth" && !proxy) return null;
  return {
    orgId: decodeURIComponent(orgSeg),
    app: decodeURIComponent(appSeg),
    kind,
    prefix: `/o/${orgSeg}/${appSeg}/${kind}`,
    proxy,
  };
}

// Headers the platform's own distributions add for the platform to check. They
// have done their work once `authorize` has answered: the app is not a reader.
const PLATFORM_PROOF_HEADERS = new Set(["x-dilaya-origin-verify", "x-dilaya-region-verify"]);
const withoutProofs = (headers) =>
  Object.fromEntries(Object.entries(headers).filter(([name]) => !PLATFORM_PROOF_HEADERS.has(name.toLowerCase())));

/** The event as the literal per-app route used to deliver it, less the platform's own proof headers. */
function legacyEvent(event, target, authorizerContext) {
  const routeKey = target.proxy
    ? `ANY ${target.prefix}/{proxy+}`
    : `ANY ${target.prefix}`;
  const out = {
    ...event,
    routeKey,
    ...(event.headers ? { headers: withoutProofs(event.headers) } : {}),
    requestContext: {
      ...(event.requestContext || {}),
      routeKey,
      authorizer: { lambda: authorizerContext || {} },
    },
  };
  if (target.proxy) out.pathParameters = { proxy: target.proxy };
  else delete out.pathParameters;
  return out;
}

/**
 * deps: { authorize(event), appRow(orgId, app) → registry app item | null,
 *         authFunctionName, appFunctionPrefix, lambda?, mark?(step) }
 * `mark` is the cold-start step timer (cold-timing.js): a no-op when absent
 * and on every warm invocation.
 */
function makeFrontDoor(deps) {
  const mark = typeof deps.mark === "function" ? deps.mark : () => {};
  // Loaded on first use: the authorizer path (legacy routes) never needs it.
  // maxAttempts 1 — a POST must never be replayed behind the visitor's back.
  let lambda = deps.lambda;
  const invoke = (input, abortSignal) => {
    const sdk = require("@aws-sdk/client-lambda");
    if (!lambda) lambda = new sdk.LambdaClient({ maxAttempts: 1 });
    mark("lambda_sdk_load");
    return lambda.send(new sdk.InvokeCommand(input), { abortSignal });
  };
  const deadlineMs = deps.appDeadlineMs || APP_DEADLINE_MS;

  function functionFor(target, row) {
    if (target.kind === "auth") return deps.authFunctionName || null;
    if (!row) return null;
    const fn = target.kind === "site-stg" ? row.stgLambdaFunctionName : row.lambdaFunctionName;
    // Only ever a function the platform created for a tenant: never a name a
    // registry row could point anywhere else.
    if (typeof fn !== "string" || !deps.appFunctionPrefix || !fn.startsWith(deps.appFunctionPrefix)) {
      return null;
    }
    return fn;
  }

  return async function frontDoor(event) {
    const entered = Date.now();
    const target = parseTarget(event.rawPath || event.requestContext?.http?.path || "");
    if (!target) return NOT_FOUND();

    const verdict = await deps.authorize(event);
    if (verdict && !verdict.isAuthorized && verdict.context?.refused === "reduced_rate") {
      return busyReply(event.rawPath || event.requestContext?.http?.path || "");
    }
    if (verdict && !verdict.isAuthorized && verdict.context?.refused === "allowance_stop") {
      return stoppedReply(event.rawPath || event.requestContext?.http?.path || "");
    }
    if (!verdict || !verdict.isAuthorized) return FORBIDDEN();

    let row = null;
    if (target.kind !== "auth") {
      try {
        row = await deps.appRow(target.orgId, target.app);
      } catch (err) {
        console.error("front-door: registry lookup failed:", err?.message || err);
        return APP_BUSY();
      }
    }
    mark("app_row");
    const fn = functionFor(target, row);
    if (!fn) return NOT_FOUND();

    const started = Date.now();
    // The budget counts from the request's arrival: authorize + the registry
    // lookup already spent part of API Gateway's 30 s.
    const abort = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, Math.max(0, deadlineMs - (started - entered)));
    const tooSlow = new Promise((resolve) => abort.signal.addEventListener("abort", () => resolve(null)));
    let res;
    try {
      // Raced as well as aborted: the answer must not depend on the SDK
      // honouring the signal promptly.
      res = await Promise.race([
        invoke(
          {
            FunctionName: fn,
            Payload: Buffer.from(JSON.stringify(legacyEvent(event, target, verdict.context))),
          },
          abort.signal
        ),
        tooSlow,
      ]);
    } catch (err) {
      // An abort surfaces as the SDK's AbortError: that is the timeout below.
      if (!timedOut) {
        const name = err?.name || "";
        console.error(JSON.stringify({ type: "front_door_invoke_failed", org: target.orgId, app: target.app, kind: target.kind, error: name, message: String(err?.message || err).slice(0, 200) }));
        if (name === "ResourceNotFoundException") return NOT_FOUND();
        if (name === "TooManyRequestsException") return APP_BUSY();
        return APP_FAILED();
      }
    } finally {
      clearTimeout(timer);
      mark("app_invoke");
    }
    if (timedOut) {
      console.error(JSON.stringify({ type: "front_door_app_timeout", org: target.orgId, app: target.app, kind: target.kind, ms: Date.now() - started, totalMs: Date.now() - entered, deadlineMs }));
      return APP_TOO_SLOW();
    }
    if (res.FunctionError) {
      console.error(JSON.stringify({ type: "front_door_app_error", org: target.orgId, app: target.app, kind: target.kind, functionError: res.FunctionError, ms: Date.now() - started }));
      return APP_FAILED();
    }
    const text = Buffer.from(res.Payload || []).toString("utf8");
    // Returned VERBATIM: API Gateway then applies to it the very inference it
    // applied to the app's own answer (a bare object/string → 200 JSON body).
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      return APP_FAILED();
    }
  };
}

module.exports = { FRONT_DOOR_ROUTE_KEYS, makeFrontDoor, isFrontDoorEvent, parseTarget, legacyEvent };
