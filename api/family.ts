import { neon } from "@neondatabase/serverless";
import { createRemoteJWKSet, jwtVerify } from "jose";
declare const process: { env: Record<string, string | undefined> };

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const JWKS_URL = process.env.NEON_AUTH_JWKS_URL ?? "https://ep-winter-moon-bidwyuwl.neonauth.c-5.ap-southeast-1.aws.neon.tech/neondb/auth/.well-known/jwks.json";
const ALLOWED_ORIGINS = new Set(["https://mayuu-p.github.io"]);
let sqlClient: ReturnType<typeof neon> | null = null;
let jwks: ReturnType<typeof createRemoteJWKSet> | null = null;
const sql = () => sqlClient ?? (sqlClient = neon(DATABASE_URL));
const keySet = () => jwks ?? (jwks = createRemoteJWKSet(new URL(JWKS_URL)));
const fail = (res: any, status: number, message: string, origin?: string) => send(res,status,{error:message},origin);
function send(res:any,status:number,data:any,origin?:string){
  res.setHeader("Content-Type","application/json; charset=utf-8");
  res.setHeader("Cache-Control","no-store");
  if(origin && ALLOWED_ORIGINS.has(origin)){res.setHeader("Access-Control-Allow-Origin",origin);res.setHeader("Vary","Origin");}
  return res.status(status).json(data);
}
const sha = async (s:string) => {
  const b=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,"0")).join("");
};
async function currentUser(req:any){
  const token=String(req.headers.authorization||"").replace(/^Bearer\s+/i,"");
  if(!token) return null;
  try{
    const {payload}=await jwtVerify(token,keySet(),{algorithms:["EdDSA"]});
    const id=String(payload.sub||"");
    if(!/^[0-9a-f-]{36}$/i.test(id)) return null;
    const users=await sql().query('SELECT id::text,email FROM neon_auth."user" WHERE id=$1::uuid LIMIT 1',[id]);
    if(!users.length)return null;
    const profiles=await sql().query("SELECT user_id::text,display_name,role FROM public.family_guard_profiles WHERE user_id=$1::uuid LIMIT 1",[id]);
    const profile=profiles[0];
    return {id,email:users[0].email,display_name:profile?.display_name||null,role:profile?.role||null};
  }catch{return null;}
}
async function family(uid:string){
  const rows=await sql().query("SELECT * FROM public.family_guard_links WHERE parent_user_id=$1::uuid OR child_user_id=$1::uuid LIMIT 1",[uid]);
  return rows[0]||null;
}
export default async function handler(req:any,res:any){
  const origin=String(req.headers.origin||"");
  if(origin && !ALLOWED_ORIGINS.has(origin)) return fail(res,403,"Origin not allowed.");
  if(req.method==="OPTIONS"){
    if(origin)res.setHeader("Access-Control-Allow-Origin",origin);
    res.setHeader("Access-Control-Allow-Methods","GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers","Authorization, Content-Type");
    res.setHeader("Access-Control-Max-Age","600");
    return res.status(204).end();
  }
  if(!["GET","POST"].includes(String(req.method)))return fail(res,405,"Method not allowed.",origin);
  if(!DATABASE_URL || !JWKS_URL)return fail(res,503,"Neon is not configured.",origin);
  try{
    const u=new URL(req.url,"https://api.mayuu.app");
    const path=u.searchParams.get("path")||"";
    const body=req.body&&typeof req.body==="object"?req.body:{};
    if(path==="api/auth/profile"&&req.method==="POST"){
      const tokenUser=await currentUser(req);if(!tokenUser)return fail(res,401,"Authentication required.",origin);
      const existing=await sql().query("SELECT user_id::text,display_name,role FROM public.family_guard_profiles WHERE user_id=$1::uuid LIMIT 1",[tokenUser.id]);
      if(existing.length)return send(res,200,{user:{id:tokenUser.id,displayName:existing[0].display_name,role:existing[0].role}},origin);
      const role=String(body.role||"");
      const displayName=String(body.displayName||"").trim().slice(0,80);
      if(!["parent","child"].includes(role)||displayName.length<2)return fail(res,400,"Enter a valid display name and account type.",origin);
      await sql().query("INSERT INTO public.family_guard_profiles(user_id,display_name,role) VALUES($1::uuid,$2,$3)",[tokenUser.id,displayName,role]);
      return send(res,201,{user:{id:tokenUser.id,displayName,role}},origin);
    }
    const user=await currentUser(req);
    if(!user)return fail(res,401,"Authentication required. Sign in again.",origin);
    if(!user.role)return fail(res,403,"Complete your family profile first.",origin);
    if(path==="api/family/pairing-code"&&req.method==="POST"){
      if(user.role!=="parent")return fail(res,403,"Only a parent account can create a pairing code.",origin);
      const raw=String(Math.floor(100000+Math.random()*900000));
      await sql().query("INSERT INTO public.family_guard_pairing_codes(parent_user_id,code_hash,expires_at) VALUES($1::uuid,$2,now()+interval '15 minutes')",[user.id,await sha(raw)]);
      return send(res,201,{code:raw,expiresInMinutes:15},origin);
    }
    if(path==="api/family/redeem-code"&&req.method==="POST"){
      if(user.role!=="child")return fail(res,403,"Use a child account to redeem a parent code.",origin);
      const hash=await sha(String(body.code||"").trim());
      const rows=await sql().query("WITH claimed AS (UPDATE public.family_guard_pairing_codes SET redeemed_at=now() WHERE id=(SELECT id FROM public.family_guard_pairing_codes WHERE code_hash=$1 AND redeemed_at IS NULL AND expires_at>now() ORDER BY created_at DESC LIMIT 1 FOR UPDATE SKIP LOCKED) AND redeemed_at IS NULL RETURNING parent_user_id) INSERT INTO public.family_guard_links(parent_user_id,child_user_id,sharing_enabled) SELECT parent_user_id,$2::uuid,false FROM claimed RETURNING id",[hash,user.id]);
      if(!rows.length)return fail(res,404,"Pairing code is invalid, expired, or already used.",origin);
      return send(res,200,{ok:true},origin);
    }
    if(path==="api/family/status"&&req.method==="GET"){
      const link=await family(user.id);if(!link)return send(res,200,{linked:false,sharingEnabled:false},origin);
      if(user.role==="child")return send(res,200,{linked:true,sharingEnabled:link.sharing_enabled===true},origin);
      const cp=await sql().query("SELECT display_name,role FROM public.family_guard_profiles WHERE user_id=$1::uuid LIMIT 1",[link.child_user_id]);
      return send(res,200,{linked:true,child:{sharingEnabled:link.sharing_enabled===true,displayName:cp[0]?.display_name||"Child"}},origin);
    }
    if(path==="api/sharing/consent"&&req.method==="POST"){
      if(user.role!=="child")return fail(res,403,"Only the child can change location sharing consent.",origin);
      const link=await family(user.id);if(!link)return fail(res,404,"Link with a parent first.",origin);
      const enabled=body.enabled===true;
      await sql().query("UPDATE public.family_guard_links SET sharing_enabled=$1,consent_updated_at=now() WHERE id=$2::uuid AND child_user_id=$3::uuid",[enabled,link.id,user.id]);
      return send(res,200,{sharingEnabled:enabled},origin);
    }
    if(path==="api/location"&&req.method==="POST"){
      if(user.role!=="child")return fail(res,403,"Only child accounts can share location.",origin);
      const link=await family(user.id);if(!link||!link.sharing_enabled)return fail(res,403,"Location sharing is paused or not authorized.",origin);
      const lat=Number(body.latitude),lng=Number(body.longitude),accuracy=body.accuracyM==null?null:Number(body.accuracyM),battery=body.batteryLevel==null?null:Number(body.batteryLevel);
      if(!Number.isFinite(lat)||lat< -90||lat>90||!Number.isFinite(lng)||lng< -180||lng>180||(accuracy!==null&&(!Number.isFinite(accuracy)||accuracy<0||accuracy>100000))||(battery!==null&&(!Number.isInteger(battery)||battery<0||battery>100)))return fail(res,400,"Invalid location or telemetry values.",origin);
      const recorded=body.recordedAt?new Date(body.recordedAt):new Date();
      if(!Number.isFinite(recorded.getTime())||recorded.getTime()>Date.now()+120000)return fail(res,400,"Invalid location timestamp.",origin);
      await sql().query("INSERT INTO public.family_guard_locations(family_link_id,child_user_id,latitude,longitude,accuracy_m,battery_level,recorded_at) VALUES($1::uuid,$2::uuid,$3,$4,$5,$6,$7)",[link.id,user.id,lat,lng,accuracy,battery,recorded.toISOString()]);
      return send(res,201,{ok:true},origin);
    }
    if(path==="api/family/child/location"&&req.method==="GET"){
      if(user.role!=="parent")return fail(res,403,"Parent account required.",origin);
      const link=await family(user.id);if(!link||!link.sharing_enabled)return send(res,200,{location:null},origin);
      const rows=await sql().query("SELECT latitude,longitude,accuracy_m,battery_level,recorded_at FROM public.family_guard_locations WHERE child_user_id=$1::uuid ORDER BY recorded_at DESC LIMIT 1",[link.child_user_id]);
      const p=rows[0];
      return send(res,200,{location:p?{latitude:Number(p.latitude),longitude:Number(p.longitude),accuracyM:p.accuracy_m,batteryLevel:p.battery_level,recorded_at:p.recorded_at}:null},origin);
    }
    if(path==="api/sos"&&req.method==="POST"){
      if(user.role!=="child")return fail(res,403,"Only child accounts can send SOS.",origin);
      const link=await family(user.id);if(!link)return fail(res,404,"Link with a parent first.",origin);
      const lat=body.latitude==null?null:Number(body.latitude),lng=body.longitude==null?null:Number(body.longitude);
      if(lat!==null&&(!Number.isFinite(lat)||lat< -90||lat>90)||lng!==null&&(!Number.isFinite(lng)||lng< -180||lng>180))return fail(res,400,"Invalid SOS coordinates.",origin);
      await sql().query("INSERT INTO public.family_guard_sos(family_link_id,child_user_id,latitude,longitude,message) VALUES($1::uuid,$2::uuid,$3,$4,$5)",[link.id,user.id,lat,lng,String(body.message||"SOS emergency").slice(0,300)]);
      return send(res,201,{ok:true},origin);
    }
    if(path==="api/check-ins"&&req.method==="POST"){
      if(user.role!=="child")return fail(res,403,"Child account required.",origin);
      const link=await family(user.id);if(!link)return fail(res,404,"Link with a parent first.",origin);
      await sql().query("INSERT INTO public.family_guard_checkins(family_link_id,child_user_id,message) VALUES($1::uuid,$2::uuid,$3)",[link.id,user.id,String(body.message||"Reached safely").slice(0,300)]);
      return send(res,201,{ok:true},origin);
    }
    if(path==="api/geofences"&&req.method==="POST"){
      if(user.role!=="parent")return fail(res,403,"Parent account required.",origin);
      const link=await family(user.id);if(!link)return fail(res,404,"No child linked.",origin);
      const radius=Number(body.radiusM||150),lat=Number(body.latitude),lng=Number(body.longitude);
      if(!Number.isInteger(radius)||radius<50||radius>10000||!Number.isFinite(lat)||lat< -90||lat>90||!Number.isFinite(lng)||lng< -180||lng>180)return fail(res,400,"Invalid safe-zone details.",origin);
      await sql().query("INSERT INTO public.family_guard_geofences(family_link_id,name,latitude,longitude,radius_m) VALUES($1::uuid,$2,$3,$4,$5)",[link.id,String(body.name||"Safe Zone").slice(0,80),lat,lng,radius]);
      return send(res,201,{ok:true},origin);
    }
    return fail(res,404,"Endpoint not found.",origin);
  }catch(error){console.error("Family Neon API error",error);return fail(res,500,"Unexpected server error.",origin);}
}