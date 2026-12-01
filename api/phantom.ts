import { neon } from "@neondatabase/serverless";
import { createRemoteJWKSet, jwtVerify } from "jose";

declare const process: { env: Record<string, string | undefined> };
const DATABASE_URL = process.env.DATABASE_URL ?? "";
const NEON_AUTH_JWKS_URL = process.env.NEON_AUTH_JWKS_URL ?? "https://ep-winter-moon-bidwyuwl.neonauth.c-5.ap-southeast-1.aws.neon.tech/neondb/auth/.well-known/jwks.json";
const DASHBOARD_ORIGIN = process.env.DASHBOARD_ORIGIN ?? "https://mayuu-p.github.io";
const OWNER_EMAIL = "mayur99@gmail.com";
let sqlClient;
let jwks;
const getSql = () => sqlClient ?? (sqlClient = neon(DATABASE_URL));
const getJwks = () => jwks ?? (jwks = createRemoteJWKSet(new URL(NEON_AUTH_JWKS_URL)));

const encoder = new TextEncoder();

class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message); this.status = status; this.code = code;
  }
}
const json = (body: unknown, status = 200, origin: string | null = null) => new Response(JSON.stringify(body), {
  status,
  headers: {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store, max-age=0",
    "Pragma": "no-cache",
    "Vary": "Origin",
    ...(origin ? {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-device-session, x-install-id",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Max-Age": "600"
    } : {})
  }
});
const sha256 = async (value: string) => {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
};
const randomHex = (bytes = 32) => {
  const value = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(value, b => b.toString(16).padStart(2, "0")).join("");
};
const asText = (value: unknown, max = 120) => typeof value === "string" ? value.trim().slice(0, max) : "";
const validUuid = (v: unknown) => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
const nowIso = () => new Date().toISOString();
const observedIp = (req: Request) => {
  const candidate = req.headers.get("cf-connecting-ip") || req.headers.get("x-real-ip") || "";
  return candidate && candidate.length <= 64 && /^[0-9a-fA-F:.]+$/.test(candidate) ? candidate : null;
};

function assertConfigured() {
  if (!DATABASE_URL || !NEON_AUTH_JWKS_URL) throw new ApiError(503, "server_not_configured", "Neon database or authentication is not configured.");
}
const TABLES = new Set([
  "phantom_audit_logs","phantom_device_commands","phantom_device_locations","phantom_device_telemetry",
  "phantom_devices","phantom_enrollment_tokens","phantom_redirect_clicks","phantom_redirect_telemetry",
  "phantom_web_commands","phantom_web_enrollments","phantom_web_invites","phantom_web_locations","phantom_web_signals"
]);
const ident = (value) => {
  if (!/^[a-z_][a-z0-9_]*$/i.test(value)) throw new ApiError(400,"invalid_identifier","Invalid database identifier.");
  return '"' + value + '"';
};
function buildWhere(params, values) {
  const parts = [];
  const addCondition = (column, expression) => {
    const col = ident(column);
    const m = String(expression).match(/^(?:(not)\.)?(eq|neq|gt|gte|lt|lte|is|in|like|ilike)\.(.*)$/s);
    if (!m) throw new ApiError(400,"invalid_filter","Unsupported database filter.");
    const neg = !!m[1], op = m[2], raw = m[3];
    if (op === "is" && raw === "null") { parts.push(col + (neg ? " IS NOT NULL" : " IS NULL")); return; }
    if (op === "eq" && raw === "null") { parts.push(col + (neg ? " IS NOT NULL" : " IS NULL")); return; }
    if (op === "in") {
      const list = raw.replace(/^\(|\)$/g,"").split(",").map(v=>v.replace(/^"|"$/g,""));
      if (!list.length || list.length > 500) throw new ApiError(400,"invalid_filter","Invalid IN filter.");
      values.push(list); parts.push((neg ? "NOT " : "") + "(" + col + "::text = ANY($" + values.length + "::text[]))"); return;
    }
    const operators = {eq:"=",neq:"<>",gt:">",gte:">=",lt:"<",lte:"<=",like:"LIKE",ilike:"ILIKE"};
    values.push(raw);
    parts.push(col + (neg ? " NOT" : "") + " " + operators[op] + " $" + values.length);
  };
  for (const [key,value] of params.entries()) {
    if (["select","order","limit","offset"].includes(key)) continue;
    if (key === "or") {
      const raw=String(value).replace(/^\(|\)$/g,"");
      const branches=raw.split(",");
      if (!branches.length || branches.length>10) throw new ApiError(400,"invalid_filter","Invalid OR filter.");
      const orParts=[];
      for(const branch of branches){
        const m=branch.match(/^([a-z_][a-z0-9_]*)\.(.+)$/i);
        if(!m) throw new ApiError(400,"invalid_filter","Invalid OR filter.");
        const before=parts.length; addCondition(m[1],m[2]); orParts.push(parts.pop());
      }
      parts.push("(" + orParts.join(" OR ") + ")");
      continue;
    }
    addCondition(key,value);
  }
  return parts.length ? " WHERE " + parts.join(" AND ") : "";
}
async function rest(table, query = "", init: any = {}) {
  assertConfigured();
  if (!TABLES.has(table)) throw new ApiError(400,"table_not_allowed","This table is not exposed by the PHANTOM API.");
  const method = String(init.method || "GET").toUpperCase();
  const params = new URLSearchParams(query);
  const values = [];
  if (method === "GET") {
    const projection = (params.get("select") || "*").split(",").map(x=>x.trim());
    if (projection.some(x=>x!=="*" && !/^[a-z_][a-z0-9_]*$/i.test(x))) throw new ApiError(400,"invalid_projection","Invalid select projection.");
    const columns = projection.includes("*") ? "*" : projection.map(ident).join(",");
    const where = buildWhere(params,values);
    let order = "";
    const orderValue=params.get("order");
    if(orderValue){
      const terms=orderValue.split(",").map(term=>{
        const m=term.trim().match(/^([a-z_][a-z0-9_]*)(?:\.(asc|desc))?$/i);
        if(!m) throw new ApiError(400,"invalid_order","Invalid order expression.");
        return ident(m[1]) + " " + (m[2]||"asc").toUpperCase();
      });
      order=" ORDER BY "+terms.join(",");
    }
    const limitRaw=params.get("limit");
    const limit=limitRaw===null?500:Math.max(0,Math.min(1000,Number(limitRaw)));
    if(!Number.isInteger(limit)) throw new ApiError(400,"invalid_limit","Invalid query limit.");
    const offsetRaw=params.get("offset");
    const offset=offsetRaw===null?0:Math.max(0,Math.min(100000,Number(offsetRaw)));
    if(!Number.isInteger(offset)) throw new ApiError(400,"invalid_offset","Invalid query offset.");
    return await getSql().query("SELECT "+columns+" FROM public."+ident(table)+where+order+" LIMIT "+limit+" OFFSET "+offset,values);
  }
  const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
  if (method === "POST") {
    const rows=Array.isArray(body)?body:[body];
    if(!rows.length || rows.length>100) throw new ApiError(400,"invalid_insert","Invalid insert payload.");
    const cols=Object.keys(rows[0]||{});
    if(!cols.length || cols.some(c=>!/^([a-z_][a-z0-9_]*)$/i.test(c))) throw new ApiError(400,"invalid_insert","Invalid insert columns.");
    const placeholders=rows.map(row=>{
      const rowValues=cols.map(c=>row[c]);
      values.push(...rowValues);
      return "("+rowValues.map((_,i)=>"$"+(values.length-rowValues.length+i+1)).join(",")+")";
    });
    return await getSql().query("INSERT INTO public."+ident(table)+" ("+cols.map(ident).join(",")+") VALUES "+placeholders.join(",")+" RETURNING *",values);
  }
  if (method === "PATCH") {
    const cols=Object.keys(body||{});
    if(!cols.length || cols.some(c=>!/^([a-z_][a-z0-9_]*)$/i.test(c))) throw new ApiError(400,"invalid_update","Invalid update columns.");
    const set=cols.map(c=>{values.push(body[c]);return ident(c)+" = $"+values.length;}).join(",");
    const where=buildWhere(params,values);
    if(!where) throw new ApiError(400,"unscoped_update","An update must include a filter.");
    return await getSql().query("UPDATE public."+ident(table)+" SET "+set+where+" RETURNING *",values);
  }
  throw new ApiError(405,"method_not_allowed","Unsupported database method.");
}
const select = (table, params) => rest(table,new URLSearchParams(params).toString(),{method:"GET"});
const insert = (table,row) => rest(table,"",{method:"POST",body:JSON.stringify(row)});
const patch = (table,params,row) => rest(table,new URLSearchParams(params).toString(),{method:"PATCH",body:JSON.stringify(row)});
async function owner(req) {
  const auth=req.headers.get("authorization")||"";
  if(!auth.startsWith("Bearer ")) throw new ApiError(401,"unauthorized_owner","Sign in as the owner first.");
  try {
    const {payload}=await jwtVerify(auth.slice(7),getJwks(),{algorithms:["EdDSA"]});
    const id=String(payload.sub||"");
    if(!validUuid(id)) throw new Error("Invalid subject");
    const users=await getSql().query("SELECT id::text,email FROM neon_auth.\"user\" WHERE id=$1::uuid LIMIT 1",[id]);
    const user=users[0];
    if(!user) throw new Error("User not found");
    if(String(user.email||"").toLowerCase()!==OWNER_EMAIL) throw new ApiError(403,"unauthorized_owner","This account is not allowlisted as the owner.");
    return {id,email:OWNER_EMAIL};
  } catch(error) {
    if(error instanceof ApiError) throw error;
    throw new ApiError(401,"unauthorized_owner","Owner session is invalid or expired.");
  }
}
async function deviceSession(req: Request) {
  const raw = req.headers.get("x-device-session") || "";
  if (raw.length < 32 || raw.length > 256) throw new ApiError(401, "invalid_device_session", "Device session is invalid.");
  const hash = await sha256(raw);
  const rows = await select("phantom_devices", { select: "id,owner_user_id,status,revoked_at,consented_at", session_hash: "eq." + hash, limit: "1" });
  const device = rows?.[0];
  if (!device) throw new ApiError(401, "invalid_device_session", "Device session is invalid.");
  if (device.status === "revoked" || device.revoked_at) throw new ApiError(403, "revoked_device", "This device has been revoked.");
  if (!device.consented_at || Date.now() - new Date(device.consented_at).getTime() > 90 * 24 * 60 * 60_000) throw new ApiError(401, "session_expired", "Device session expired. Enroll this device again.");
  return device;
}
async function webSession(req: Request) {
  const raw = req.headers.get("x-device-session") || "";
  if (raw.length < 32 || raw.length > 256) throw new ApiError(401, "invalid_web_session", "Browser session is invalid.");
  const hash = await sha256(raw);
  const rows = await select("phantom_web_enrollments", { select: "id,owner_user_id,status,revoked_at,consented_at,browser_info", session_hash: "eq." + hash, limit: "1" });
  const enrollment = rows?.[0];
  if (!enrollment) throw new ApiError(401, "invalid_web_session", "Browser session is invalid.");
  if (enrollment.status === "revoked" || enrollment.revoked_at) throw new ApiError(403, "revoked_device", "This browser enrollment has been revoked.");
  if (!enrollment.consented_at || Date.now() - new Date(enrollment.consented_at).getTime() > 90 * 24 * 60 * 60_000) throw new ApiError(401, "session_expired", "Browser session expired. Enroll this browser again.");
  return enrollment;
}
async function audit(event_type: string, actor_user_id: string | null, device_id: string | null, event_details: Record<string, unknown> = {}) {
  await insert("phantom_audit_logs", { event_type, actor_user_id, device_id, event_details });
}
function requiredConsent(body: any) {
  if (body?.consent !== true) throw new ApiError(400, "consent_required", "Explicit device-user consent is required.");
}
function sanitizeBrowserInfo(value: any) {
  const info = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const battery = info.battery_percent == null ? null : Number(info.battery_percent);
  const downlink = info.downlink_mbps == null ? null : Number(info.downlink_mbps);
  const rtt = info.rtt_ms == null ? null : Number(info.rtt_ms);
  const width = info.screen_width == null ? null : Number(info.screen_width);
  const height = info.screen_height == null ? null : Number(info.screen_height);
  return {
    userAgent: asText(info.userAgent, 300) || null, platform: asText(info.platform, 80) || null,
    language: asText(info.language, 40) || null, online: typeof info.online === "boolean" ? info.online : null,
    network_type: asText(info.network_type, 40) || null,
    downlink_mbps: downlink !== null && Number.isFinite(downlink) && downlink >= 0 && downlink <= 10000 ? downlink : null,
    rtt_ms: rtt !== null && Number.isFinite(rtt) && rtt >= 0 && rtt <= 600000 ? Math.round(rtt) : null,
    battery_percent: battery !== null && Number.isInteger(battery) && battery >= 0 && battery <= 100 ? battery : null,
    charging: typeof info.charging === "boolean" ? info.charging : null,
    screen_width: width !== null && Number.isInteger(width) && width >= 0 && width <= 20000 ? width : null,
    screen_height: height !== null && Number.isInteger(height) && height >= 0 && height <= 20000 ? height : null
  };
}
function validateLocation(body: any) {
  const latitude = Number(body?.latitude), longitude = Number(body?.longitude);
  const accuracy = body?.accuracy_m == null ? null : Number(body.accuracy_m);
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
      !Number.isFinite(longitude) || longitude < -180 || longitude > 180 ||
      (accuracy !== null && (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > 100000))) {
    throw new ApiError(400, "invalid_coordinates", "Coordinates or accuracy are outside valid ranges.");
  }
  const captured = body?.captured_at ? new Date(body.captured_at) : new Date();
  if (!Number.isFinite(captured.getTime()) || captured.getTime() > Date.now() + 120000) throw new ApiError(400, "invalid_timestamp", "Location timestamp is invalid.");
  return { latitude, longitude, accuracy_m: accuracy, captured_at: captured.toISOString() };
}
async function handle(action: string, body: any, req: Request) {
  if (action === "health") { await select("phantom_devices", { select: "id", limit: "0" }); return { status: "ready", api_version: "0.3.0", configured: true, database: "reachable" }; }
  if (action === "dashboard_data") {
    const user = await owner(req);
    const devices = await select("phantom_devices", {
      select: "id,device_label,manufacturer,model,android_version,app_version,status,battery_percent,network_type,observed_public_ip,last_seen_at,revoked_at,consented_at,last_location_at,created_at",
      owner_user_id: "eq." + user.id, order: "last_seen_at.desc", limit: "200"
    });
    const web = await select("phantom_web_enrollments", {
      select: "id,label,browser_info,observed_public_ip,status,consented_at,last_seen_at,revoked_at,created_at",
      owner_user_id: "eq." + user.id, order: "last_seen_at.desc", limit: "200"
    });
    const deviceIds = (devices || []).map((d: any) => d.id).filter(validUuid);
    const enrollmentIds = (web || []).map((d: any) => d.id).filter(validUuid);
    const inFilter = (ids: string[]) => "in.(" + ids.join(",") + ")";
    const telemetry = deviceIds.length ? await select("phantom_device_telemetry", {
      select: "id,device_id,battery_percent,charging,network_type,observed_public_ip,recorded_at",
      device_id: inFilter(deviceIds), order: "recorded_at.desc", limit: "200"
    }) : [];
    const locations = deviceIds.length ? await select("phantom_device_locations", {
      select: "id,device_id,latitude,longitude,accuracy_m,captured_at",
      device_id: inFilter(deviceIds), order: "captured_at.desc", limit: "200"
    }) : [];
    const commands = deviceIds.length ? await select("phantom_device_commands", {
      select: "id,device_id,command_type,status,expires_at,acknowledged_at,completed_at,created_at",
      device_id: inFilter(deviceIds), order: "created_at.desc", limit: "200"
    }) : [];
    const webLocations = enrollmentIds.length ? await select("phantom_web_locations", {
      select: "id,enrollment_id,latitude,longitude,accuracy_m,captured_at",
      enrollment_id: inFilter(enrollmentIds), order: "captured_at.desc", limit: "1000"
    }) : [];
    const webCommands = await select("phantom_web_commands", {
      select: "id,enrollment_id,command,status,created_at,acknowledged_at,expires_at",
      owner_user_id: "eq." + user.id, order: "created_at.desc", limit: "200"
    });
    const allInvites = await select("phantom_web_invites", {
      select: "id,label,destination_url,expires_at,redeemed_at,created_at",
      owner_user_id: "eq." + user.id, order: "created_at.desc", limit: "200"
    });
    const tokens = await select("phantom_enrollment_tokens", {
      select: "id,device_label,expires_at,redeemed_at,created_at",
      owner_user_id: "eq." + user.id, order: "created_at.desc", limit: "200"
    });
    const redirects = await select("phantom_redirect_clicks", {
      select: "id,invite_id,label,destination_url,clicked_at",
      owner_user_id: "eq." + user.id, order: "clicked_at.desc", limit: "500"
    });
    const redirectTelemetry = await select("phantom_redirect_telemetry", {
      select: "id,invite_id,consent_state,consented_at,revoked_at,expires_at,battery_percent,charging,network_type,online,latitude,longitude,accuracy_m,updated_at,created_at",
      owner_user_id: "eq." + user.id, order: "updated_at.desc", limit: "1000"
    });
    const auditByActor = await select("phantom_audit_logs", {
      select: "id,device_id,actor_user_id,event_type,event_details,created_at",
      actor_user_id: "eq." + user.id, order: "created_at.desc", limit: "200"
    });
    const auditByDevice = deviceIds.length ? await select("phantom_audit_logs", {
      select: "id,device_id,actor_user_id,event_type,event_details,created_at",
      device_id: inFilter(deviceIds), order: "created_at.desc", limit: "200"
    }) : [];
    const auditMap = new Map<string, any>();
    for (const row of [...(auditByActor || []), ...(auditByDevice || [])]) auditMap.set(row.id, row);
    const auditRows = Array.from(auditMap.values()).sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()).slice(0, 200);
    return {
      devices: devices || [], web: web || [], telemetry: telemetry || [], locations: locations || [],
      webLocations: webLocations || [], audit: auditRows, commands: commands || [], webCommands: webCommands || [],
      invites: (allInvites || []).filter((x: any) => !x.destination_url),
      redirectLinks: (allInvites || []).filter((x: any) => !!x.destination_url),
      tokens: tokens || [], redirects: redirects || [], redirectTelemetry: redirectTelemetry || []
    };
  }
  if (action === "redirect_create") {
    const user = await owner(req), label = asText(body?.label, 80), destination = asText(body?.destination_url, 2048);
    if (!label) throw new ApiError(400, "invalid_label", "Enter a redirect label.");
    let parsed: URL;
    try { parsed = new URL(destination); } catch { throw new ApiError(400, "invalid_destination", "Enter a valid HTTPS destination URL."); }
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) throw new ApiError(400, "invalid_destination", "Only public HTTPS destination URLs are allowed.");
    const token = randomHex(32), expires_at = new Date(Date.now() + 90 * 24 * 60 * 60_000).toISOString();
    const rows = await insert("phantom_web_invites", { owner_user_id: user.id, label, token_hash: await sha256(token), expires_at, destination_url: parsed.toString() });
    const link = rows?.[0];
    if (!link) throw new ApiError(500, "redirect_create_failed", "Redirect link could not be created.");
    await audit("redirect_link_created", user.id, null, { label, expires_at });
    return { id: link.id, redirect_url: DASHBOARD_ORIGIN.replace(/\/$/, "") + "/Mayuu_Control/redirect.html?token=" + token, expires_at };
  }
  if (action === "redirect_resolve") {
    const tokenRaw = asText(body?.token, 64).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(tokenRaw)) throw new ApiError(404, "redirect_not_found", "This redirect link is invalid or expired.");
    const links = await select("phantom_web_invites", { select: "id,owner_user_id,label,destination_url,expires_at", token_hash: "eq." + await sha256(tokenRaw), destination_url: "not.is.null", expires_at: "gt." + nowIso(), limit: "1" });
    const link = links?.[0];
    if (!link) throw new ApiError(404, "redirect_not_found", "This redirect link is invalid or expired.");
    await insert("phantom_redirect_clicks", { invite_id: link.id, owner_user_id: link.owner_user_id, label: link.label, destination_url: link.destination_url });
    let visitorSession: string | null = null;
    if (body?.share_telemetry === true) {
      visitorSession = randomHex(32);
      await insert("phantom_redirect_telemetry", {
        invite_id: link.id, owner_user_id: link.owner_user_id,
        visitor_session_hash: await sha256(visitorSession),
        consent_state: "pending", expires_at: new Date(Date.now() + 2 * 60 * 60_000).toISOString()
      });
    }
    return { destination_url: link.destination_url, invite_id: link.id, visitor_session: visitorSession, label: link.label };
  }
  if (action === "redirect_telemetry_start") {
    const raw = asText(body?.visitor_session, 64).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(raw)) throw new ApiError(401, "invalid_visitor_session", "Visitor session is invalid.");
    const rows = await patch("phantom_redirect_telemetry", {
      visitor_session_hash: "eq." + await sha256(raw), consent_state: "eq.pending", expires_at: "gt." + nowIso()
    }, { consent_state: "active", consented_at: nowIso(), updated_at: nowIso() });
    if (!rows?.length) throw new ApiError(409, "visitor_session_closed", "This visitor session is expired or already closed.");
    return { ok: true, consented_at: rows[0].consented_at };
  }
  if (action === "redirect_telemetry_update") {
    const raw = asText(body?.visitor_session, 64).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(raw)) throw new ApiError(401, "invalid_visitor_session", "Visitor session is invalid.");
    const battery = body?.battery_percent == null ? null : Number(body.battery_percent);
    const charging = typeof body?.charging === "boolean" ? body.charging : null;
    const online = typeof body?.online === "boolean" ? body.online : null;
    const network = asText(body?.network_type, 48);
    const latitude = body?.latitude == null ? null : Number(body.latitude);
    const longitude = body?.longitude == null ? null : Number(body.longitude);
    const accuracy = body?.accuracy_m == null ? null : Number(body.accuracy_m);
    if (battery !== null && (!Number.isInteger(battery) || battery < 0 || battery > 100)) throw new ApiError(400, "invalid_battery", "Battery percentage is invalid.");
    if ((latitude === null) !== (longitude === null) ||
      (latitude !== null && (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
       !Number.isFinite(longitude) || longitude! < -180 || longitude! > 180)) ||
      (accuracy !== null && (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > 100000))) {
      throw new ApiError(400, "invalid_telemetry", "Telemetry values are outside valid ranges.");
    }
    const allowedNetworks = ["Wi-Fi", "Cellular", "Offline", "Connected (type unavailable)", "2G", "3G", "4G", "5G", "Unknown"];
    if (network && !allowedNetworks.includes(network)) throw new ApiError(400, "invalid_network", "Network type is invalid.");
    const rows = await patch("phantom_redirect_telemetry", {
      visitor_session_hash: "eq." + await sha256(raw), consent_state: "eq.active", expires_at: "gt." + nowIso()
    }, {
      battery_percent: battery, charging, online, network_type: network || null,
      latitude, longitude, accuracy_m: accuracy, updated_at: nowIso()
    });
    if (!rows?.length) throw new ApiError(409, "visitor_session_closed", "Sharing has stopped or this session has expired.");
    return { ok: true, updated_at: rows[0].updated_at };
  }
  if (action === "redirect_telemetry_stop" || action === "redirect_telemetry_deny") {
    const raw = asText(body?.visitor_session, 64).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(raw)) throw new ApiError(401, "invalid_visitor_session", "Visitor session is invalid.");
    const nextState = action === "redirect_telemetry_deny" ? "denied" : "stopped";
    const rows = await patch("phantom_redirect_telemetry", {
      visitor_session_hash: "eq." + await sha256(raw), consent_state: "in.(pending,active)", expires_at: "gt." + nowIso()
    }, { consent_state: nextState, revoked_at: nowIso(), updated_at: nowIso() });
    return { ok: true, stopped: !!rows?.length };
  }
  if (action === "android_code_create") {
    const user = await owner(req);
    const label = asText(body?.device_label, 80);
    if (!label) throw new ApiError(400, "invalid_label", "Enter a device label.");
    const code = randomHex(32), expires_at = new Date(Date.now() + 15 * 60_000).toISOString();
    await insert("phantom_enrollment_tokens", { owner_user_id: user.id, device_label: label, token_hash: await sha256(code), expires_at });
    await audit("android_enrollment_code_created", user.id, null, { label });
    return { code, expires_at, message: "Code created. It can be used once within 15 minutes." };
  }
  if (action === "browser_invite_create") {
    const user = await owner(req);
    const label = asText(body?.label, 80);
    if (!label) throw new ApiError(400, "invalid_label", "Enter a browser device label.");
    const token = randomHex(32), expires_at = new Date(Date.now() + 30 * 60_000).toISOString();
    await insert("phantom_web_invites", { owner_user_id: user.id, label, token_hash: await sha256(token), expires_at });
    await audit("browser_invite_created", user.id, null, { label });
    return { token, expires_at, enrollment_url: DASHBOARD_ORIGIN.replace(/\/$/, "") + "/Mayuu_Control/enroll.html?invite=" + token };
  }
  if (action === "device_consent_deny") {
    const code = asText(body?.code, 64).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(code)) throw new ApiError(400, "invalid_code", "Invalid code.");
    const tokens = await select("phantom_enrollment_tokens", { select: "id,owner_user_id,device_label,expires_at,redeemed_at", token_hash: "eq." + await sha256(code), limit: "1" });
    const token = tokens?.[0];
    if (!token) throw new ApiError(404, "invalid_code", "Invalid code.");
    await audit("consent_denied", token.owner_user_id, null, { platform: "android", actor_type: "device_user", invitation_id: token.id, device_label: token.device_label });
    return { ok: true, denied: true };
  }
  if (action === "device_redeem") {
    requiredConsent(body);
    const code = asText(body?.code, 64).toLowerCase(), install_id = asText(body?.install_id, 36);
    if (!/^[0-9a-f]{64}$/.test(code)) throw new ApiError(400, "invalid_code", "Invalid code.");
    if (!validUuid(install_id)) throw new ApiError(400, "invalid_install_id", "Installation ID is invalid.");
    const tokens = await select("phantom_enrollment_tokens", { select: "id,owner_user_id,device_label,expires_at,redeemed_at", token_hash: "eq." + await sha256(code), limit: "1" });
    const token = tokens?.[0];
    if (!token) throw new ApiError(404, "invalid_code", "Invalid code.");
    if (token.redeemed_at) throw new ApiError(409, "already_used", "Already-used code.");
    if (new Date(token.expires_at).getTime() <= Date.now()) throw new ApiError(410, "expired_code", "Expired code.");
    const existingRows = await select("phantom_devices", { select: "id,status,revoked_at,consented_at", owner_user_id: "eq." + token.owner_user_id, install_id: "eq." + install_id, limit: "1" });
    const existing = existingRows?.[0];
    if (existing && existing.status !== "revoked" && !existing.revoked_at && existing.consented_at && Date.now() - new Date(existing.consented_at).getTime() <= 90 * 24 * 60 * 60_000) throw new ApiError(409, "already_enrolled", "This installation is already enrolled.");
    const claimed = await patch("phantom_enrollment_tokens", { id: "eq." + token.id, redeemed_at: "is.null", expires_at: "gt." + nowIso() }, { redeemed_at: nowIso() });
    if (!claimed?.length) throw new ApiError(409, "already_used", "This code has already been used or expired.");
    const session_secret = randomHex(32);
    const devicePayload = {
      device_label: asText(body?.device_label, 80) || token.device_label,
      manufacturer: asText(body?.manufacturer, 80) || null, model: asText(body?.model, 100) || null,
      android_version: asText(body?.android_version, 40) || null, app_version: asText(body?.app_version, 40) || null,
      status: "online", session_hash: await sha256(session_secret), consented_at: nowIso(),
      last_seen_at: nowIso(), revoked_at: null, updated_at: nowIso()
    };
    const rows = existing
      ? await patch("phantom_devices", { id: "eq." + existing.id, owner_user_id: "eq." + token.owner_user_id }, devicePayload)
      : await insert("phantom_devices", { owner_user_id: token.owner_user_id, install_id, ...devicePayload });
    const device = rows?.[0];
    if (!device) throw new ApiError(500, "enrollment_failed", "Device enrollment could not be completed.");
    await audit("device_enrolled", token.owner_user_id, device.id, { install_id });
    await audit("consent_accepted", token.owner_user_id, device.id, { platform: "android" });
    return { device_id: device.id, session_secret, enrolled_at: device.consented_at };
  }
  if (action === "device_heartbeat") {
    const device = await deviceSession(req);
    const battery = body?.battery_percent == null ? null : Number(body.battery_percent);
    if (battery !== null && (!Number.isInteger(battery) || battery < 0 || battery > 100)) throw new ApiError(400, "invalid_telemetry", "Battery percentage must be between 0 and 100.");
    const network = asText(body?.network_type, 40) || null;
    const ip = observedIp(req);
    const patchRows = await patch("phantom_devices", { id: "eq." + device.id, status: "neq.revoked" }, {
      last_seen_at: nowIso(), status: "online", battery_percent: battery, network_type: network,
      observed_public_ip: ip, manufacturer: asText(body?.manufacturer, 80) || undefined,
      model: asText(body?.model, 100) || undefined, android_version: asText(body?.android_version, 40) || undefined,
      app_version: asText(body?.app_version, 40) || undefined, updated_at: nowIso()
    });
    if (!patchRows?.length) throw new ApiError(403, "revoked_device", "Device is no longer active.");
    await insert("phantom_device_telemetry", { device_id: device.id, battery_percent: battery, charging: typeof body?.charging === "boolean" ? body.charging : null, network_type: network, observed_public_ip: ip });
    return { ok: true, server_time: nowIso(), next_heartbeat_seconds: 30 };
  }
  if (action === "device_location") {
    const device = await deviceSession(req), location = validateLocation(body);
    await insert("phantom_device_locations", { device_id: device.id, ...location });
    await patch("phantom_devices", { id: "eq." + device.id }, { last_location_at: nowIso(), updated_at: nowIso() });
    await audit("location_shared", device.owner_user_id, device.id, { accuracy_m: location.accuracy_m, captured_at: location.captured_at });
    return { ok: true, saved_at: nowIso() };
  }
  if (action === "device_poll") {
    const device = await deviceSession(req);
    await patch("phantom_device_commands", { device_id: "eq." + device.id, status: "eq.pending", expires_at: "lte." + nowIso() }, { status: "expired" });
    const commands = await select("phantom_device_commands", { select: "id,command_type,payload,nonce,expires_at,created_at", device_id: "eq." + device.id, status: "eq.pending", expires_at: "gt." + nowIso(), order: "created_at.asc", limit: "20" });
    for (const c of commands || []) await patch("phantom_device_commands", { id: "eq." + c.id, device_id: "eq." + device.id, status: "eq.pending" }, { status: "delivered" });
    return { commands: commands || [], server_time: nowIso() };
  }
  if (action === "device_ack") {
    const device = await deviceSession(req), id = body?.command_id, next = asText(body?.status, 20);
    if (!validUuid(id) || !["acknowledged", "completed", "failed"].includes(next)) throw new ApiError(400, "invalid_ack", "Command acknowledgment is invalid.");
    const update: Record<string, unknown> = { status: next };
    if (next === "acknowledged") update.acknowledged_at = nowIso();
    if (next === "completed") { update.acknowledged_at = nowIso(); update.completed_at = nowIso(); }
    const rows = await patch("phantom_device_commands", { id: "eq." + id, device_id: "eq." + device.id, expires_at: "gt." + nowIso(), status: "in.(pending,delivered,acknowledged)" }, update);
    if (!rows?.length) throw new ApiError(404, "command_not_found", "Command not found, expired or already closed.");
    await audit("recovery_command_" + next, device.owner_user_id, device.id, { command_id: id });
    return { ok: true, status: next };
  }
  if (action === "device_command_create") {
    const user = await owner(req), device_id = body?.device_id, type = asText(body?.command_type, 40);
    if (!validUuid(device_id)) throw new ApiError(400, "invalid_device", "Select one valid device.");
    if (!["ring", "lost_mode", "recovery_message", "screen_share_request"].includes(type)) throw new ApiError(400, "unsupported_command", "This recovery command is not supported.");
    const found = await select("phantom_devices", { select: "id,status,revoked_at", id: "eq." + device_id, owner_user_id: "eq." + user.id, limit: "1" });
    if (!found?.length || found[0].status === "revoked" || found[0].revoked_at) throw new ApiError(404, "device_not_found", "Device not found or access revoked.");
    const payload: Record<string, unknown> = {};
    if (type === "recovery_message") {
      const message = asText(body?.message, 300); if (!message) throw new ApiError(400, "invalid_message", "Enter a recovery message."); payload.message = message;
    }
    if (type === "lost_mode") payload.enabled = true;
    const expires_at = new Date(Date.now() + 5 * 60_000).toISOString();
    const rows = await insert("phantom_device_commands", { device_id, requested_by: user.id, command_type: type, payload, expires_at });
    await audit("recovery_command_sent", user.id, device_id, { command_type: type, command_id: rows?.[0]?.id });
    return { command: rows?.[0] || null };
  }
  if (action === "device_session_stop") {
    const device = await deviceSession(req);
    const rows = await patch("phantom_devices", { id: "eq." + device.id, status: "neq.revoked" }, { status: "revoked", revoked_at: nowIso(), session_hash: null, updated_at: nowIso() });
    if (!rows?.length) throw new ApiError(409, "session_already_stopped", "This device session has already ended.");
    await audit("device_session_stopped", device.owner_user_id, device.id, {});
    return { ok: true, stopped_at: nowIso() };
  }
  if (action === "device_revoke") {
    const user = await owner(req), device_id = body?.device_id;
    if (!validUuid(device_id)) throw new ApiError(400, "invalid_device", "Select one valid device.");
    const rows = await patch("phantom_devices", { id: "eq." + device_id, owner_user_id: "eq." + user.id, status: "neq.revoked" }, { status: "revoked", revoked_at: nowIso(), session_hash: null, updated_at: nowIso() });
    if (!rows?.length) throw new ApiError(404, "device_not_found", "Device not found or already revoked.");
    await audit("device_revoked", user.id, device_id, {});
    return { ok: true, revoked_at: nowIso() };
  }
  if (action === "web_consent_deny") {
    const tokenRaw = asText(body?.invite, 64).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(tokenRaw)) throw new ApiError(400, "invalid_invite", "Invalid browser invitation.");
    const invites = await select("phantom_web_invites", { select: "id,owner_user_id,label,expires_at,redeemed_at", token_hash: "eq." + await sha256(tokenRaw), destination_url: "is.null", limit: "1" });
    const invite = invites?.[0];
    if (!invite) throw new ApiError(404, "invalid_invite", "Invalid browser invitation.");
    await audit("consent_denied", invite.owner_user_id, null, { platform: "browser", actor_type: "browser_user", invite_id: invite.id, label: invite.label });
    return { ok: true, denied: true };
  }
  if (action === "web_redeem") {
    requiredConsent(body);
    const tokenRaw = asText(body?.invite, 64).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(tokenRaw)) throw new ApiError(400, "invalid_invite", "Invalid browser invitation.");
    const invites = await select("phantom_web_invites", { select: "id,owner_user_id,label,expires_at,redeemed_at", token_hash: "eq." + await sha256(tokenRaw), destination_url: "is.null", limit: "1" });
    const invite = invites?.[0];
    if (!invite) throw new ApiError(404, "invalid_invite", "Invalid browser invitation.");
    if (invite.redeemed_at) throw new ApiError(409, "already_used", "This browser invitation has already been used.");
    if (new Date(invite.expires_at).getTime() <= Date.now()) throw new ApiError(410, "expired_invite", "This browser invitation has expired.");
    const claimed = await patch("phantom_web_invites", { id: "eq." + invite.id, redeemed_at: "is.null", expires_at: "gt." + nowIso() }, { redeemed_at: nowIso() });
    if (!claimed?.length) throw new ApiError(409, "already_used", "This browser invitation has already been used or expired.");
    const session_secret = randomHex(32);
    const rows = await insert("phantom_web_enrollments", {
      owner_user_id: invite.owner_user_id, invite_id: invite.id, label: asText(body?.label, 80) || invite.label,
      session_hash: await sha256(session_secret), browser_info: sanitizeBrowserInfo(body?.browser_info),
      observed_public_ip: observedIp(req), status: "online", consented_at: nowIso(), last_seen_at: nowIso()
    });
    const enrollment = rows?.[0];
    if (!enrollment) throw new ApiError(500, "enrollment_failed", "Browser enrollment could not be completed.");
    await audit("browser_device_enrolled", invite.owner_user_id, null, { enrollment_id: enrollment.id, label: enrollment.label });
    await audit("consent_accepted", invite.owner_user_id, null, { platform: "browser", actor_type: "browser_user", enrollment_id: enrollment.id });
    return { enrollment_id: enrollment.id, session_secret, owner_display: OWNER_EMAIL, consented_at: enrollment.consented_at };
  }
  if (action === "web_heartbeat") {
    const enrollment = await webSession(req);
    await patch("phantom_web_enrollments", { id: "eq." + enrollment.id, status: "neq.revoked" }, {
      last_seen_at: nowIso(), observed_public_ip: observedIp(req), status: "online",
      browser_info: sanitizeBrowserInfo(body?.browser_info)
    });
    return { ok: true, server_time: nowIso() };
  }
  if (action === "web_location") {
    const enrollment = await webSession(req), location = validateLocation(body);
    await insert("phantom_web_locations", { enrollment_id: enrollment.id, ...location });
    await audit("browser_location_shared", enrollment.owner_user_id, null, { enrollment_id: enrollment.id, accuracy_m: location.accuracy_m });
    return { ok: true, saved_at: nowIso() };
  }
  if (action === "web_command_create") {
    const user = await owner(req), enrollment_id = body?.enrollment_id, command = asText(body?.command, 40);
    if (!validUuid(enrollment_id) || !["ring", "lost_mode", "clear_lost_mode"].includes(command)) throw new ApiError(400, "invalid_command", "Browser command is invalid.");
    const found = await select("phantom_web_enrollments", { select: "id,status,revoked_at", id: "eq." + enrollment_id, owner_user_id: "eq." + user.id, limit: "1" });
    if (!found?.length || found[0].status === "revoked") throw new ApiError(404, "enrollment_not_found", "Browser enrollment not found or revoked.");
    const expires_at = new Date(Date.now() + 5 * 60_000).toISOString();
    const rows = await insert("phantom_web_commands", { owner_user_id: user.id, enrollment_id, command, payload: {}, status: "queued", expires_at });
    await audit("browser_recovery_command_sent", user.id, null, { enrollment_id, command, command_id: rows?.[0]?.id });
    return { command: rows?.[0] || null };
  }
  if (action === "web_command_poll") {
    const enrollment = await webSession(req);
    await patch("phantom_web_commands", { enrollment_id: "eq." + enrollment.id, status: "eq.queued", expires_at: "lte." + nowIso() }, { status: "expired" });
    const rows = await select("phantom_web_commands", { select: "id,command,payload,status,created_at,expires_at", enrollment_id: "eq." + enrollment.id, owner_user_id: "eq." + enrollment.owner_user_id, status: "eq.queued", expires_at: "gt." + nowIso(), order: "created_at.asc", limit: "20" });
    for (const c of rows || []) await patch("phantom_web_commands", { id: "eq." + c.id, enrollment_id: "eq." + enrollment.id, status: "eq.queued" }, { status: "delivered", delivered_at: nowIso() });
    return { commands: rows || [], server_time: nowIso() };
  }
  if (action === "web_command_ack") {
    const enrollment = await webSession(req), id = body?.command_id, next = asText(body?.status, 20);
    if (!validUuid(id) || !["acknowledged", "failed"].includes(next)) throw new ApiError(400, "invalid_ack", "Command acknowledgment is invalid.");
    const rows = await patch("phantom_web_commands", { id: "eq." + id, enrollment_id: "eq." + enrollment.id, owner_user_id: "eq." + enrollment.owner_user_id, status: "eq.delivered", expires_at: "gt." + nowIso() }, { status: next, acknowledged_at: nowIso() });
    if (!rows?.length) throw new ApiError(404, "command_not_found", "Command not found or already closed.");
    await audit("browser_recovery_command_" + next, enrollment.owner_user_id, null, { enrollment_id: enrollment.id, command_id: id });
    return { ok: true, status: next };
  }
  if (action === "web_session_stop") {
    const enrollment = await webSession(req);
    const rows = await patch("phantom_web_enrollments", { id: "eq." + enrollment.id, status: "neq.revoked" }, { status: "revoked", revoked_at: nowIso() });
    if (!rows?.length) throw new ApiError(409, "session_already_stopped", "This browser session has already ended.");
    await audit("browser_session_stopped", enrollment.owner_user_id, null, { enrollment_id: enrollment.id });
    return { ok: true, stopped_at: nowIso() };
  }
  if (action === "web_revoke") {
    const user = await owner(req), enrollment_id = body?.enrollment_id;
    if (!validUuid(enrollment_id)) throw new ApiError(400, "invalid_enrollment", "Select a valid browser enrollment.");
    const rows = await patch("phantom_web_enrollments", { id: "eq." + enrollment_id, owner_user_id: "eq." + user.id, status: "neq.revoked" }, { status: "revoked", revoked_at: nowIso() });
    if (!rows?.length) throw new ApiError(404, "enrollment_not_found", "Browser enrollment not found or already revoked.");
    await audit("browser_device_revoked", user.id, null, { enrollment_id });
    return { ok: true };
  }
  throw new ApiError(400, "unknown_action", "Unknown PHANTOM RECOVER action.");
}

async function serve(req) {
  const origin=req.headers.get("origin");
  const allowedOrigin=origin && origin===DASHBOARD_ORIGIN ? origin : null;
  if(origin && !allowedOrigin) return json({error:"origin_not_allowed"},403);
  if(req.method==="OPTIONS") return new Response(null,{status:204,headers:allowedOrigin?{
    "Access-Control-Allow-Origin":allowedOrigin,
    "Access-Control-Allow-Headers":"authorization, apikey, content-type, x-device-session, x-install-id",
    "Access-Control-Allow-Methods":"POST, OPTIONS","Access-Control-Max-Age":"600","Vary":"Origin"
  }:{"Vary":"Origin"}});
  if(req.method!=="POST") return json({error:"method_not_allowed"},405,allowedOrigin);
  let requestAction="unknown";
  try {
    assertConfigured();
    const rawBody=await req.text();
    if(encoder.encode(rawBody).byteLength>16384) throw new ApiError(413,"body_too_large","Request body is too large.");
    let body;
    try { body=JSON.parse(rawBody); } catch { throw new ApiError(400,"invalid_json","Request body must be valid JSON."); }
    if(!body || typeof body!=="object" || Array.isArray(body)) throw new ApiError(400,"invalid_body","Request body must be an object.");
    const action=asText(body.action,50);
    requestAction=action||"unknown";
    const result=await handle(action,body,req);
    return json({ok:true,...result},200,allowedOrigin);
  } catch(error) {
    const e=error instanceof ApiError?error:new ApiError(500,"internal_error","The request could not be completed.");
    if((e.status===401||e.status===403)&&DATABASE_URL){
      try { await audit("authentication_failure",null,null,{action:requestAction,reason:e.code}); } catch {}
    }
    return json({ok:false,error:e.code,message:e.message},e.status,allowedOrigin);
  }
}
export default async function handler(req,res) {
  const method=String(req.method||"GET").toUpperCase();
  const headers=new Headers();
  for(const [key,value] of Object.entries(req.headers||{})){
    if(Array.isArray(value)) headers.set(key,value.join(","));
    else if(value!==undefined) headers.set(key,String(value));
  }
  let body;
  if(method!=="GET"&&method!=="HEAD"){
    if(typeof req.body==="string") body=req.body;
    else if(req.body!==undefined) body=JSON.stringify(req.body);
    else body="";
  }
  const request=new Request("https://api.mayuu.app/api/phantom",{method,headers,body});
  const response=await serve(request);
  response.headers.forEach((value,key)=>res.setHeader(key,value));
  res.status(response.status).send(await response.text());
}
