// The SITE COOKIE: proof, for the edge, that this browser signed in to this
// closed site. Static sections are served from storage and never reach the
// authorizer; the edge cannot verify an ID token (no public-key check there),
// but it can compute an HMAC (lib/stack/app-content/router-static-session.ts).
//
//   dilaya_site = <exp>.<HMAC-SHA256(key, "<org>|<app>|<exp>"), base64url>
//
// It lives exactly as long as the ID token it is issued with, is bound to one
// app, and carries nothing about the person. Issued only for an app the platform
// closes, and only on a deployment that has the key (lib/stack/site-session-key.ts).
"use strict";
const crypto = require("crypto");

const SITE_COOKIE = "dilaya_site";
const siteKey = () => process.env.SITE_SESSION_KEY || "";

/** The cookie's value, or null when this deployment or this token gives none. */
function siteCookieValue(orgId, app, idToken) {
  if (!siteKey()) return null;
  let exp;
  try {
    exp = Math.floor(Number(JSON.parse(Buffer.from(String(idToken).split(".")[1], "base64url").toString("utf8")).exp));
  } catch (err) {
    return null;
  }
  if (!Number.isFinite(exp)) return null;
  return `${exp}.${crypto.createHmac("sha256", siteKey()).update(`${orgId}|${app}|${exp}`).digest("base64url")}`;
}

module.exports = { SITE_COOKIE, siteCookieValue };
