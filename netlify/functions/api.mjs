export default async (request, context) => {
  const env = {
    ALLOWED_ORIGINS: Netlify.env.get("ALLOWED_ORIGINS"),
    DRIVE_FOLDER_ID: Netlify.env.get("DRIVE_FOLDER_ID"),
    FIREBASE_DB_URL: Netlify.env.get("FIREBASE_DB_URL"),
    GCP_CLIENT_EMAIL: Netlify.env.get("GCP_CLIENT_EMAIL"),
    GCP_PRIVATE_KEY: Netlify.env.get("GCP_PRIVATE_KEY"),
  };
  const url = new URL(request.url);
  const origin = request.headers.get("Origin") || "";
  if (request.method === "OPTIONS") return handleOptions(env, origin);
  if (url.pathname === "/health") return jsonResponse({ ok: true, service: "hilal-worker" }, 200, env, origin);
  if (url.pathname === "/api/backup" || url.pathname === "/api/backup/meta") {
    if (request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, 405, env, origin);
    return handleBackup(request, env, origin, url.pathname.endsWith("/meta"));
  }
  return jsonResponse({ error: "Not found" }, 404, env, origin);
};

export const config = { path: ["/health", "/api/backup", "/api/backup/meta"] };

const BACKUP_NAME = "hilal_backup.json";

let cachedToken = null;
let cachedTokenExp = 0;

async function handleBackup(request, env, origin, metaOnly) {
  const authHeader = request.headers.get("Authorization") || "";
  if (!authHeader.startsWith("Bearer ")) {
    return jsonResponse({ error: "Missing Authorization header" }, 401, env, origin);
  }
  const idToken = authHeader.slice(7).trim();
  const user = await verifyFirebaseToken(idToken, env);
  if (!user) return jsonResponse({ error: "Invalid Firebase ID token" }, 401, env, origin);

  const allowed = await isAllowedMember(user.uid, env, idToken);
  if (!allowed) return jsonResponse({ error: "User is not an approved member" }, 403, env, origin);

  const accessToken = await getGoogleAccessToken(env);
  const file = await findBackupFile(accessToken, env.DRIVE_FOLDER_ID);
  if (!file) return jsonResponse({ error: "Backup file not found" }, 404, env, origin);

  const etag = file.md5Checksum || file.modifiedTime;
  if (metaOnly) {
    return jsonResponse({
      name: file.name,
      size: Number(file.size || 0),
      modifiedTime: file.modifiedTime,
      md5Checksum: file.md5Checksum || null,
      version: etag,
    }, 200, env, origin, { ETag: `"${etag}"` });
  }

  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch && ifNoneMatch.replace(/"/g, "") === etag) {
    return new Response(null, { status: 304, headers: { ...corsHeaders(env, origin), ETag: `"${etag}"` } });
  }

  const downloadUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?alt=media`;
  const driveRes = await fetch(downloadUrl, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!driveRes.ok) {
    const text = await driveRes.text();
    return jsonResponse({ error: "Drive download failed", details: text }, 502, env, origin);
  }
  return new Response(driveRes.body, {
    status: 200,
    headers: {
      ...corsHeaders(env, origin),
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
      ETag: `"${etag}"`,
    },
  });
}

async function verifyFirebaseToken(idToken, env) {
  const parts = idToken.split(".");
  if (parts.length !== 3) return null;
  let payload;
  try {
    payload = JSON.parse(base64UrlDecode(parts[1]));
  } catch { return null; }
  const now = Math.floor(Date.now() / 1000);
  if (!payload.sub || payload.exp <= now) return null;
  return { uid: payload.sub, email: payload.email || null };
}

async function isAllowedMember(uid, env, idToken) {
  const base = (env.FIREBASE_DB_URL || "").replace(/\/$/, "");
  if (!base) return false;
  const url = `${base}/members/${encodeURIComponent(uid)}.json?auth=${encodeURIComponent(idToken)}`;
  const res = await fetch(url);
  if (!res.ok) return false;
  const data = await res.json();
  return !!data && data.approved === true;
}

async function getGoogleAccessToken(env) {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedTokenExp > now + 60) return cachedToken;

  const header = { alg: "RS256", typ: "JWT" };
  const claim = {
    iss: env.GCP_CLIENT_EMAIL,
    scope: "https://www.googleapis.com/auth/drive.readonly",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  };
  const unsigned = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(claim))}`;
  const signature = await signRs256(unsigned, env.GCP_PRIVATE_KEY);
  const jwt = `${unsigned}.${signature}`;

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });
  if (!res.ok) throw new Error("Google token request failed: " + (await res.text()));
  const data = await res.json();
  cachedToken = data.access_token;
  cachedTokenExp = now + (data.expires_in || 3600);
  return cachedToken;
}

async function findBackupFile(accessToken, folderId) {
  const q = `'${folderId}' in parents and name = '${BACKUP_NAME}' and trashed = false`;
  const params = new URLSearchParams({
    q,
    fields: "files(id,name,size,modifiedTime,md5Checksum)",
    orderBy: "modifiedTime desc",
    pageSize: "1",
  });
  const res = await fetch(`https://www.googleapis.com/drive/v3/files?${params}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) throw new Error("Drive list failed: " + (await res.text()));
  const data = await res.json();
  return data.files && data.files[0] ? data.files[0] : null;
}

async function signRs256(message, privateKeyPem) {
  const pem = (privateKeyPem || "").replace(/\\n/g, "\n");
  const b64 = pem.replace(/-----BEGIN PRIVATE KEY-----/, "").replace(/-----END PRIVATE KEY-----/, "").replace(/\s+/g, "");
  const keyData = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    "pkcs8", keyData,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false, ["sign"]
  );
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(message));
  return base64UrlEncodeBytes(new Uint8Array(sig));
}

function base64UrlEncode(str) {
  return base64UrlEncodeBytes(new TextEncoder().encode(str));
}
function base64UrlEncodeBytes(bytes) {
  let bin = "";
  bytes.forEach(b => bin += String.fromCharCode(b));
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function base64UrlDecode(str) {
  str = str.replace(/-/g, "+").replace(/_/g, "/");
  while (str.length % 4) str += "=";
  const bin = atob(str);
  const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function corsHeaders(env, origin) {
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
  const allowOrigin = allowed.includes("*") ? "*" : (allowed.includes(origin) ? origin : (allowed[0] || "*"));
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, If-None-Match",
    "Access-Control-Expose-Headers": "ETag",
    "Vary": "Origin",
  };
}
function handleOptions(env, origin) {
  return new Response(null, { status: 204, headers: corsHeaders(env, origin) });
}
function jsonResponse(obj, status, env, origin, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...corsHeaders(env, origin), "Content-Type": "application/json; charset=utf-8", ...extra },
  });
}
