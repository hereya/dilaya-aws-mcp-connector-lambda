// What a visitor gets when an org past its monthly allowance is also past its
// reduced rate for this minute (see checkReducedRate in index.js): a 429 that
// says the truth in plain words — busy, try again in a minute. No mention of a
// plan or an allowance: that is the owner's business, not the visitor's.
//
// Only the front door can say it. A legacy literal route has API Gateway in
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

// Paths called by scripts, which expect JSON. Decided on the path, like the
// edge's login gate: the `Accept` header is not forwarded to the origin.
const SCRIPT_PATH_RE = /^\/o\/[^/]+\/[^/]+\/(?:(?:site|site-stg)\/api(?:\/|$)|auth\/passkey\/)/;

/** The 429 for `rawPath`. Never cached; Retry-After = the start of the next minute. */
function busyReply(rawPath, now = new Date()) {
  const headers = {
    "cache-control": "no-store",
    "retry-after": String(60 - now.getUTCSeconds()),
  };
  if (SCRIPT_PATH_RE.test(rawPath || "")) {
    return {
      statusCode: 429,
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ message: "This site is very busy. Try again in a minute." }),
    };
  }
  return {
    statusCode: 429,
    headers: { ...headers, "content-type": "text/html; charset=utf-8" },
    body: PAGE,
  };
}

module.exports = { busyReply };
