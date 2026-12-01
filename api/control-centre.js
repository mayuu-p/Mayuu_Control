import { neon } from "@neondatabase/serverless";
import { createRemoteJWKSet, jwtVerify } from "jose";
const DATABASE_URL=process.env.DATABASE_URL||"";
const JWKS_URL=process.env.NEON_AUTH_JWKS_URL||"";
const NEON_API_KEY=process.env.NEON_API_KEY||"";
const PROJECT_KEYS={"royal-scene-76482234":process.env.NEON_API_KEY_PHANTOM||NEON_API_KEY,"square-lab-35462968":process.env.NEON_API_KEY_QR||NEON_API_KEY,"raspy-cloud-79946839":process.env.NEON_API_KEY_MAYUR||NEON_API_KEY};
const ORG_ID=process.env.NEON_ORG_ID||"org-rough-rain-01039784";
const ORIGIN=process.env.DASHBOARD_ORIGIN||"https://mayuu-p.github.io";
const ADMINS=new Set(["mayur99@gmail.com"]);
const ALLOWED=new Set((process.env.CONTROLLED_PROJECT_IDS||"royal-scene-76482234,square-lab-35462968,raspy-cloud-79946839").split(",").map(x=>x.trim()).filter(Boolean));
let jwks;
const keys=()=>jwks||(jwks=createRemoteJWKSet(new URL(JWKS_URL)));
function send(res,status,data,origin){res.setHeader("Content-Type","application/json; charset=utf-8");res.setHeader("Cache-Control","no-store");if(origin===ORIGIN){res.setHeader("Access-Control-Allow-Origin",ORIGIN);res.setHeader("Vary","Origin");}return res.status(status).json(data);}
function isWrite(sql){return /\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|CREATE|GRANT|REVOKE|COMMENT|VACUUM|REINDEX|REFRESH|CALL|DO|COPY|SET|RESET)\b/i.test(sql)||/\bSELECT\b[\s\S]*\bINTO\b/i.test(sql);}
function validateSql(value){if(typeof value!=="string"||!value.trim())throw new Error("Enter a SQL query.");if(value.length>20000)throw new Error("SQL is limited to 20,000 characters.");const q=value.trim().replace(/;+\s*$/,"");if(q.includes(";"))throw new Error("Run one SQL statement at a time.");if(/\b(DROP\s+DATABASE|ALTER\s+ROLE|CREATE\s+ROLE|ALTER\s+SYSTEM|CREATE\s+EXTENSION|SET\s+ROLE|RESET\s+ROLE|pg_read_file|pg_write_file|pg_terminate_backend|pg_cancel_backend|lo_import|lo_export|COPY[\s\S]*\bPROGRAM\b)/i.test(q))throw new Error("This high-risk server/role operation is blocked.");return q;}
async function neonApi(path,key){const r=await fetch("https://console.neon.tech/api/v2"+path,{headers:{Authorization:"Bearer "+key,Accept:"application/json"},cache:"no-store"});const text=await r.text();let data;try{data=text?JSON.parse(text):null}catch{data={message:text}}if(!r.ok)throw new Error(data?.message||data?.error||("Neon API returned "+r.status));return data;}
async function adminUser(req){const token=String(req.headers.authorization||"").replace(/^Bearer\s+/i,"");if(!token)return null;try{const {payload}=await jwtVerify(token,keys(),{algorithms:["EdDSA"]});const id=String(payload.sub||"");if(!/^[0-9a-f-]{36}$/i.test(id))return null;const q=neon(DATABASE_URL);const rows=await q.query('SELECT id::text,email FROM neon_auth."user" WHERE id=$1::uuid LIMIT 1',[id]);const u=rows[0];if(!u||!ADMINS.has(String(u.email||"").toLowerCase()))return null;return u;}catch{return null;}}
async function allowedProject(projectId){if(!ALLOWED.has(projectId))throw new Error("This project is not in the server-side allowlist.");}
export default async function handler(req,res){
 const origin=String(req.headers.origin||"");if(origin&&origin!==ORIGIN)return send(res,403,{error:"Origin not allowed."},origin);
 if(req.method==="OPTIONS"){res.setHeader("Access-Control-Allow-Methods","POST, OPTIONS");res.setHeader("Access-Control-Allow-Headers","Authorization, Content-Type");return res.status(204).end();}
 if(req.method!=="POST")return send(res,405,{error:"Use POST."},origin);
 if(!DATABASE_URL||!JWKS_URL)return send(res,503,{error:"Neon Auth or database is not configured."},origin);
 try{
  const user=await adminUser(req);if(!user)return send(res,401,{error:"Sign in with the authorized Neon admin account."},origin);
  const body=req.body&&typeof req.body==="object"?req.body:{},action=String(body.action||"");
  if(action==="projects"){
   const projects=[{id:"royal-scene-76482234",name:"PHANTOM Control Centre",region:"aws-ap-southeast-1",status:"active"},{id:"square-lab-35462968",name:"QR System",region:"aws-ap-southeast-1",status:"active"},{id:"raspy-cloud-79946839",name:"Mayur (unused)",region:"aws-ap-southeast-1",status:"unused"}].filter(p=>ALLOWED.has(p.id));
   return send(res,200,{projects},origin);
  }
  const projectId=String(body.projectRef||"");if(!/^[a-z0-9-]{8,80}$/i.test(projectId))return send(res,400,{error:"Invalid project ID."},origin);
  await allowedProject(projectId);
  const apiKey=PROJECT_KEYS[projectId];if(!apiKey)return send(res,503,{error:"Add a Neon API key for this project in Vercel environment variables."},origin);
  if(action==="project"){
   const [project,branches]=await Promise.all([neonApi("/projects/"+encodeURIComponent(projectId),apiKey),neonApi("/projects/"+encodeURIComponent(projectId)+"/branches",apiKey)]);
   return send(res,200,{project:project.project||project,branches:branches.branches||[]},origin);
  }
  if(action==="query"){
   const statement=validateSql(body.sql);const write=isWrite(statement);if(write&&body.confirmWrite!==true)return send(res,409,{error:"This query may modify data or schema. Confirm the operation before running it.",confirmationRequired:true},origin);
   const branches=await neonApi("/projects/"+encodeURIComponent(projectId)+"/branches",apiKey);
   const branch=(branches.branches||[]).find(b=>b.default)|| (branches.branches||[]).find(b=>b.name==="main") || (branches.branches||[])[0];
   if(!branch?.id)throw new Error("No active branch was found for this project.");
   const databaseName=String(body.databaseName||"neondb"),roleName=String(body.roleName||"neondb_owner");
   const connection=await neonApi("/projects/"+encodeURIComponent(projectId)+"/connection_uri?branch_id="+encodeURIComponent(branch.id)+"&database_name="+encodeURIComponent(databaseName)+"&role_name="+encodeURIComponent(roleName),apiKey);
   if(!connection.uri)throw new Error("Neon did not return a connection URI for this database and role.");
   const client=neon(connection.uri);
   const result=await client.query(statement);
   return send(res,200,{result,readOnly:!write,executedAt:new Date().toISOString(),branchId:branch.id},origin);
  }
  return send(res,400,{error:"Unknown action."},origin);
 }catch(error){return send(res,400,{error:error instanceof Error?error.message:"Unexpected Neon Control Centre error."},origin);}
}