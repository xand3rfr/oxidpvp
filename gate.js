// Private copy gate. The private host (old7.<domain>) serves the real site, but only to people with
// the admin password (the ADMIN_KEY secret, same one the old admin page uses) or a friend code
// made on /__admin. Everyone else gets a sign-in screen. The public domain keeps the shutdown page.
//
// A signed-in browser holds a cookie: base64url(JSON {r, id, exp}) + "." + HMAC-SHA256 of that,
// keyed with ADMIN_KEY. Friend cookies are re-checked against the code list (cached per isolate
// for a minute), so revoking a code locks its holders out within a minute.

const COOKIE = "old7";
const DAYS = 30;
const enc = new TextEncoder();

export const isPrivateHost = (host) => host.startsWith("old7.");

const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

async function hmac(key, data) {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign("HMAC", k, enc.encode(data)));
}
async function sha(s) { return b64u(await crypto.subtle.digest("SHA-256", enc.encode(s))); }
function same(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const x = enc.encode(a), y = enc.encode(b);
  let d = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) d |= (x[i % x.length] || 0) ^ (y[i % y.length] || 0);
  return d === 0;
}
async function sign(env, claims) {
  const p = b64u(enc.encode(JSON.stringify(claims)));
  return p + "." + (await hmac(env.ADMIN_KEY, p));
}
async function verify(env, token) {
  if (!token || !token.includes(".")) return null;
  const [p, s] = token.split(".");
  if (!same(s, await hmac(env.ADMIN_KEY, p))) return null;
  try {
    const c = JSON.parse(new TextDecoder().decode(unb64u(p)));
    return c.exp > Date.now() ? c : null;
  } catch { return null; }
}
const readCookie = (req) => (req.headers.get("cookie") || "").split(/;\s*/).map((x) => x.split("=")).find(([k]) => k === COOKIE)?.[1];
const store = (env) => env.GATE.get(env.GATE.idFromName("gate"));
const ask = async (env, path, body) => (await store(env).fetch(new Request("https://gate/" + path, body ? { method: "POST", body: JSON.stringify(body) } : {}))).json();

const okCache = new Map();
async function stillValid(env, c) {
  if (c.r === "a") return true;
  const hit = okCache.get(c.id);
  if (hit && hit.t > Date.now() - 60000) return hit.ok;
  const { ok } = await ask(env, "check", { id: c.id });
  okCache.set(c.id, { ok, t: Date.now() });
  return ok;
}

const NOINDEX = { "x-robots-tag": "noindex, nofollow", "cache-control": "no-store", "referrer-policy": "no-referrer" };
const html = (body, status = 200, extra = {}) => new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", ...NOINDEX, ...extra } });
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", ...NOINDEX } });
const sameOrigin = (req, url) => { const o = req.headers.get("Origin"); return !o || new URL(o).host === url.host; };

// Returns a Response to send, or null to let the real site handle the request.
export async function gate(request, env, url, brand) {
  if (!env.ADMIN_KEY) return html(page(brand, "Not set up yet", `<p class="m">The <code>ADMIN_KEY</code> secret isn't set on this Worker.</p>`), 503);
  const claims = await verify(env, readCookie(request));
  const signedIn = claims && (await stillValid(env, claims));

  if (url.pathname === "/__signin" && request.method === "POST") {
    if (!sameOrigin(request, url)) return new Response("Forbidden", { status: 403 });
    const ip = request.headers.get("CF-Connecting-IP") || "local";
    const lim = await ask(env, "limit", { ip });
    if (!lim.ok) return html(signin(brand, "Too many tries. Wait a few minutes."), 429);
    const form = await request.formData();
    const key = String(form.get("key") || "").trim().slice(0, 200);
    const next = safeNext(String(form.get("next") || "/"));
    let c = null;
    if (same(key, env.ADMIN_KEY)) c = { r: "a", id: "admin" };
    else if (/^[A-Z0-9-]{6,20}$/i.test(key)) { const f = await ask(env, "redeem", { hash: await sha(key.toUpperCase()) }); if (f.ok) c = { r: "f", id: f.id, n: f.label }; }
    if (!c) { await ask(env, "fail", { ip }); return html(signin(brand, "That code didn't work.", next), 401); }
    c.exp = Date.now() + DAYS * 864e5;
    return new Response(null, { status: 303, headers: { location: next, "set-cookie": `${COOKIE}=${await sign(env, c)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${DAYS * 86400}`, ...NOINDEX } });
  }
  if (url.pathname === "/__signout") return new Response(null, { status: 303, headers: { location: "/", "set-cookie": `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`, ...NOINDEX } });

  if (!signedIn) {
    if (url.pathname.startsWith("/api/")) return json({ error: "sign-in" }, 401);
    return html(signin(brand, "", safeNext(url.pathname + url.search)), 401);
  }

  if (url.pathname === "/__admin" || url.pathname.startsWith("/__admin/")) {
    if (claims.r !== "a") return html(page(brand, "Admins only", `<p class="m">Friend codes can play, but only the admin password opens this page.</p><a class="b" href="/">Back to the games</a>`), 403);
    if (url.pathname === "/__admin") return html(admin(brand));
    if (request.method !== "POST" || !sameOrigin(request, url)) return new Response("Forbidden", { status: 403 });
    const body = await request.json().catch(() => ({}));
    if (url.pathname === "/__admin/list") return json(await ask(env, "list"));
    if (url.pathname === "/__admin/create") {
      const label = String(body.label || "").trim().slice(0, 40) || "friend";
      const code = makeCode();
      const r = await ask(env, "create", { label, hash: await sha(code) });
      return json({ ...r, code });
    }
    if (url.pathname === "/__admin/revoke") { okCache.delete(String(body.id)); return json(await ask(env, "revoke", { id: String(body.id) })); }
    return json({ error: "unknown" }, 404);
  }
  return null;
}

// Stamps private-host responses so they never get indexed or cached publicly.
export function stamp(res) {
  if (res.status === 101) return res;
  const r = new Response(res.body, res);
  for (const [k, v] of Object.entries(NOINDEX)) if (k !== "cache-control" || !r.headers.get("cache-control")) r.headers.set(k, v);
  return r;
}

function makeCode() {
  const A = "ABCDEFGHJKMNPQRSTUVWXYZ23456789", b = crypto.getRandomValues(new Uint8Array(10));
  const s = [...b].map((x) => A[x % A.length]).join("");
  return s.slice(0, 5) + "-" + s.slice(5);
}
function safeNext(n) { return n.startsWith("/") && !n.startsWith("//") && !n.startsWith("/__") ? n.slice(0, 300) : "/"; }
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// ---- pages ----
function page(brand, title, inner) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${esc(brand.name)} · private</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Chakra+Petch:wght@500;700&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box;margin:0}html,body{min-height:100%;background:#050507;color:#eef0f4;font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
body{display:grid;place-items:center;padding:24px;background:radial-gradient(80% 60% at 50% 0%,${brand.c}22,transparent 60%),#050507}
body::before{content:"";position:fixed;inset:0;background-image:linear-gradient(rgba(255,255,255,.04) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.04) 1px,transparent 1px);background-size:44px 44px;-webkit-mask:radial-gradient(70% 70% at 50% 40%,#000,transparent);mask:radial-gradient(70% 70% at 50% 40%,#000,transparent);pointer-events:none}
.card{position:relative;width:min(440px,100%);padding:30px 28px;border:1px solid rgba(255,255,255,.1);background:rgba(14,15,20,.85);backdrop-filter:blur(12px);clip-path:polygon(0 0,calc(100% - 22px) 0,100% 22px,100% 100%,22px 100%,0 calc(100% - 22px));animation:in .6s cubic-bezier(.16,1,.3,1)}
@keyframes in{from{opacity:0;transform:translateY(16px) scale(.98)}}
.tag{font:700 11px/1 "Chakra Petch",sans-serif;letter-spacing:.24em;color:${brand.c};text-transform:uppercase}
h1{font:700 34px/1 "Chakra Petch",sans-serif;letter-spacing:.01em;margin:10px 0 6px;text-transform:uppercase}
.m{color:#9aa0ab;margin-top:6px}
form{margin-top:22px;display:grid;gap:10px}
input{height:50px;padding:0 16px;border-radius:0;border:1px solid rgba(255,255,255,.14);background:#0a0b0f;color:#fff;font:600 17px "Chakra Petch",monospace;letter-spacing:.12em;text-transform:uppercase;outline:none}
input:focus{border-color:${brand.c};box-shadow:0 0 0 3px ${brand.c}33}
button,.b{height:48px;border:0;background:${brand.c};color:#fff;font:700 15px "Chakra Petch",sans-serif;letter-spacing:.14em;text-transform:uppercase;cursor:pointer;display:inline-grid;place-items:center;padding:0 18px;text-decoration:none;clip-path:polygon(10px 0,100% 0,calc(100% - 10px) 100%,0 100%)}
button:hover,.b:hover{filter:brightness(1.12)}
.err{color:#ff6b6b;font-weight:600;font-size:14px;animation:shake .35s}
@keyframes shake{25%{transform:translateX(-6px)}75%{transform:translateX(6px)}}
code{font:13px ui-monospace,monospace;background:#16171c;padding:2px 6px}
table{width:100%;border-collapse:collapse;margin-top:16px;font-size:14px}td,th{text-align:left;padding:9px 6px;border-bottom:1px solid rgba(255,255,255,.08)}th{font:700 11px "Chakra Petch";letter-spacing:.16em;color:#7d838e;text-transform:uppercase}
.x{height:30px;font-size:12px;background:#2a1418;color:#ff8a8a;clip-path:none}
.new{display:flex;gap:8px;margin-top:18px}.new input{flex:1;height:44px;font-size:14px;letter-spacing:.04em;text-transform:none}.new button{height:44px}
.code{margin-top:14px;padding:14px;border:1px dashed ${brand.c};font:700 22px "Chakra Petch",monospace;letter-spacing:.14em;text-align:center;display:none}
.foot{margin-top:18px;font-size:13px;color:#6f7580}.foot a{color:#b9bec7}
</style></head><body><div class="card"><div class="tag">${esc(brand.name)} · private server</div><h1>${title}</h1>${inner}</div></body></html>`;
}
function signin(brand, err, next = "/") {
  return page(brand, "Access code", `<p class="m">This is the private copy of ${esc(brand.name)}. Enter your code to play.</p>
  <form method="post" action="/__signin" autocomplete="off"><input name="key" type="password" placeholder="XXXXX-XXXXX" required autofocus><input type="hidden" name="next" value="${esc(next)}">${err ? `<p class="err">${esc(err)}</p>` : ""}<button>Join server</button></form>
  <p class="foot">No code? Ask xander on Discord.</p>`);
}
function admin(brand) {
  return page(brand, "Friend codes", `<p class="m">Make a code for each friend. Revoke it and they're out within a minute. Codes show once, so copy them.</p>
  <div class="new"><input id="lb" placeholder="who's it for?" maxlength="40"><button id="mk">Make code</button></div>
  <div class="code" id="out"></div>
  <table><thead><tr><th>For</th><th>Made</th><th>Last used</th><th></th></tr></thead><tbody id="rows"><tr><td colspan="4" class="m">Loading…</td></tr></tbody></table>
  <p class="foot"><a href="/">Back to the games</a> · <a href="/__signout">Sign out</a></p>
<script>
const post=(p,b)=>fetch(p,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(b||{})}).then(r=>r.json());
const d=t=>t?new Date(t).toLocaleString():"never";
const e=s=>String(s).replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"})[c]);
async function load(){const {codes=[]}=await post("/__admin/list");rows.innerHTML=codes.length?codes.map(c=>'<tr><td>'+e(c.label)+(c.revoked?' <span class="m">(revoked)</span>':'')+'</td><td>'+d(c.created)+'</td><td>'+d(c.used)+'</td><td>'+(c.revoked?'':'<button class="x" data-id="'+e(c.id)+'">Revoke</button>')+'</td></tr>').join(""):'<tr><td colspan="4" class="m">No codes yet.</td></tr>';}
mk.onclick=async()=>{const r=await post("/__admin/create",{label:lb.value});if(r.code){out.style.display="block";out.textContent=r.code;lb.value="";load();}};
rows.onclick=async ev=>{const b=ev.target.closest("[data-id]");if(b&&confirm("Revoke this code?")){await post("/__admin/revoke",{id:b.dataset.id});load();}};
load();
</script>`);
}

// ---- storage: one Durable Object holds the codes and the sign-in rate limit ----
export class Gate {
  constructor(state) {
    this.sql = state.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS codes (id TEXT PRIMARY KEY, label TEXT, hash TEXT UNIQUE, created INTEGER, used INTEGER, revoked INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS fails (ip TEXT, at INTEGER);`);
  }
  async fetch(request) {
    const path = new URL(request.url).pathname.slice(1);
    const b = request.method === "POST" ? await request.json() : {};
    const out = (o) => new Response(JSON.stringify(o), { headers: { "content-type": "application/json" } });
    const now = Date.now();
    if (path === "check") { const r = this.sql.exec("SELECT revoked FROM codes WHERE id = ?", b.id).toArray()[0]; return out({ ok: !!r && !r.revoked }); }
    if (path === "redeem") {
      const r = this.sql.exec("SELECT id, label, revoked FROM codes WHERE hash = ?", b.hash).toArray()[0];
      if (!r || r.revoked) return out({ ok: false });
      this.sql.exec("UPDATE codes SET used = ? WHERE id = ?", now, r.id);
      return out({ ok: true, id: r.id, label: r.label });
    }
    if (path === "limit") {
      this.sql.exec("DELETE FROM fails WHERE at < ?", now - 10 * 60000);
      const n = this.sql.exec("SELECT COUNT(*) AS n FROM fails WHERE ip = ?", b.ip).toArray()[0].n;
      return out({ ok: n < 8 });
    }
    if (path === "fail") { this.sql.exec("INSERT INTO fails (ip, at) VALUES (?, ?)", b.ip, now); return out({ ok: true }); }
    if (path === "list") return out({ codes: this.sql.exec("SELECT id, label, created, used, revoked FROM codes ORDER BY created DESC").toArray() });
    if (path === "create") { const id = crypto.randomUUID(); this.sql.exec("INSERT INTO codes (id, label, hash, created) VALUES (?, ?, ?, ?)", id, b.label, b.hash, now); return out({ ok: true, id }); }
    if (path === "revoke") { this.sql.exec("UPDATE codes SET revoked = 1 WHERE id = ?", b.id); return out({ ok: true }); }
    return out({ error: "unknown" });
  }
}
