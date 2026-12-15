// STATIC SECTIONS OF A CLOSED SITE (spliced into router-function.ts).
//
// They are served from storage: no authorizer behind them. The router therefore
// asks for the SITE COOKIE (lib/auth-lambda/site-cookie.js), an HMAC it can
// compute itself: <exp>.<HMAC-SHA256(key, "<org>|<app>|<exp>")>. Everything else
// keeps its own guard: dynamic pages the authorizer, /static/* and the declared
// public prefixes none, an open site none (the test starts with the `auth` flag).
//
// Refused → the login page, which knows what to do with `s`:
//   1  no cookie, or expired → it renews the session silently and comes back;
//   2  in date but not signed by a key we hold → it asks for a sign-in, no loop.
//
// The keys sit in the code, not in the host map: they come from the origin
// secret, already written in this same distribution, and a map read per page is
// saved. Two keys while that secret rotates. No key (no origin secret) → nothing
// is emitted and the function is byte-identical.
export interface StaticSessionPieces {
  imports: string;
  prelude: string;
  branch: string;
}

export function staticSessionPieces(keys: string[]): StaticSessionPieces {
  if (!keys.length) return { imports: "", prelude: "", branch: "" };
  return {
    imports: `import crypto from 'crypto';
`,
    prelude: `var SK = ${JSON.stringify(keys)};
function site(c, o, a) {
  var t = c ? c.value.split('.') : [];
  if (t.length !== 2 || !(+t[0] * 1000 > Date.now())) return 1;
  for (var k = 0; k < SK.length; k++) {
    var w = crypto.createHmac('sha256', SK[k]).update(o + '|' + a + '|' + t[0]).digest('base64url'), x = w.length ^ t[1].length;
    for (var i = 0; i < w.length; i++) x |= w.charCodeAt(i) ^ t[1].charCodeAt(i);
    if (x === 0) return 0;
  }
  return 2;
}
`,
    branch: `      var no = e.auth && !pub ? site(ck['dilaya_site'], e.o, e.a) : 0;
      if (no) {
        return {
          statusCode: 302,
          statusDescription: 'Found',
          headers: {
            'location': { value: '/auth/login?s=' + no + '#r=' + encodeURIComponent(uri + qsOf(request)) },
            'cache-control': { value: 'no-store' }
          }
        };
      }
`,
  };
}
