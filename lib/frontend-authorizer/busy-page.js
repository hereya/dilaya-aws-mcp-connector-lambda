// The two 429s of an org past its monthly allowance (see index.js).
//
// BUSY: past its reduced rate for this minute. Plain words — busy, try again in
// a minute — and no mention of a plan: that is the owner's business.
//
// STOPPED: past the stop line. The edge answers this one in general
// (STOP_PAGE_ALLOWANCE, lib/stack/app-content/router-stop-pages.ts); this is the
// same page for the few minutes before its flag is refreshed. A test holds the
// two texts equal.
//
// Only the front door can say either. A legacy literal route has API Gateway in
// front, whose authorizer refusal is always its own bare 403.
"use strict";

const PAGE =
  '<!doctype html><html lang="fr"><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1">' +
  "<title>Site très sollicité</title>" +
  "<style>body{font:16px/1.6 system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;" +
  "color:#1c1917;background:#faf9f7}main{max-width:32rem;padding:2rem;text-align:center}h1{font-size:1.25rem;" +
  "margin:0 0 .75rem}p{margin:0 0 .5rem;color:#57534e}</style>" +
  "<main><h1>Ce site est très sollicité en ce moment</h1>" +
  "<p>Réessayez dans une minute.</p>" +
  '<p lang="en">This site is very busy right now. Please try again in a minute.</p></main></html>';

const STOPPED_PAGE =
  '<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">' +
  "<title>Plafond mensuel atteint</title>" +
  "<style>body{font:16px/1.6 system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;" +
  "color:#1c1917;background:#faf9f7}main{max-width:32rem;padding:2rem;text-align:center}h1{font-size:1.25rem;" +
  "margin:0 0 .75rem}p{margin:0 0 .5rem;color:#57534e}</style>" +
  "<main><h1>Ce site a atteint son plafond mensuel</h1>" +
  "<p>Son espace a consommé le trafic inclus dans son forfait pour ce mois-ci. Rien ne se perd : le site revient " +
  "au début du mois prochain, ou dès que son propriétaire augmente son forfait.</p>" +
  "<p lang=en>This site has reached its monthly traffic allowance. Nothing is lost — it returns at the start of " +
  "next month, or as soon as its owner raises their plan.</p></main>";

// Paths called by scripts, which expect JSON. Decided on the path, like the
// edge's login gate: the `Accept` header is not forwarded to the origin.
const SCRIPT_PATH_RE = /^\/o\/[^/]+\/[^/]+\/(?:(?:site|site-stg)\/api(?:\/|$)|auth\/passkey\/)/;

/** A 429, never cached: JSON for a script, the page for everyone else. */
function refusal(rawPath, retryAfter, message, page) {
  const json = SCRIPT_PATH_RE.test(rawPath || "");
  return {
    statusCode: 429,
    headers: {
      "cache-control": "no-store",
      "retry-after": String(retryAfter),
      "content-type": json ? "application/json" : "text/html; charset=utf-8",
    },
    body: json ? JSON.stringify({ message }) : page,
  };
}

/** Past the reduced rate. Retry-After = the start of the next minute. */
const busyReply = (rawPath, now = new Date()) =>
  refusal(rawPath, 60 - now.getUTCSeconds(), "This site is very busy. Try again in a minute.", PAGE);

/** Past the stop line. Retry-After like the edge's: the allowance may be raised. */
const stoppedReply = (rawPath) =>
  refusal(rawPath, 3600, "This site has reached its monthly traffic allowance.", STOPPED_PAGE);

module.exports = { busyReply, stoppedReply };
