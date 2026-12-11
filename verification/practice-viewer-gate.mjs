import assert from "node:assert/strict";
import path from "node:path";
import { createRequire } from "node:module";

const at = path.resolve("artifacts/api-server");
const { build } = createRequire(path.join(at, "package.json"))("esbuild");
const modules = {
  "express": "export const Router=()=>({get(){},post(){},patch(){}});",
  "@clerk/express": "export const getAuth=(request)=>request.identity; export const clerkClient={users:{getUser:async()=>globalThis.__practiceFixture.primary}};",
  "drizzle-orm": "export const eq=()=>{};",
  "@workspace/db": "export const hubUsersTable={}; export const db={select:()=>({from:()=>({where:async()=>globalThis.__practiceFixture.rows})})};",
  "@workspace/practice": "export const z={};",
};
const fixture = await build({stdin:{contents:'export { requireAccess } from "./src/lib/auth.ts";',resolveDir:at},bundle:true,platform:"node",format:"esm",write:false,plugins:[{name:"fully-fictional-dependencies",setup(b) {
  b.onResolve({filter:/^(express|@clerk\/express|drizzle-orm|@workspace\/(db|practice))$/},(args)=>({path:args.path,namespace:"fixture"}));
  b.onResolve({filter:/^\.\/logger$/},()=>({path:"logger",namespace:"fixture"}));
  b.onLoad({filter:/.*/,namespace:"fixture"},(args)=>({contents:modules[args.path] ?? "export const logger={error(){},warn(){}};"}));
}}]});
const { requireAccess } = await import("data:text/javascript;base64,"+Buffer.from(fixture.outputFiles[0].contents).toString("base64"));
const owner = "fixture-owner@example.invalid";
const email = "fixture-viewer@example.invalid";
process.env.EMC_OWNER_EMAIL=owner;
process.env.PRACTICE_AUDIT_VIEWER_ENABLED="true";
process.env.APP_ORIGIN="https://practice.example.invalid";
let checked=0;
async function check(expected, options={}) {
  const { method="GET", route="/hub", role="audit_viewer", verified=true, identityEmail=email, primaryEmail=email, disabled=false, invited=true, authenticated=true, matchesOrigin=true }=options;
  globalThis.__practiceFixture={
    rows: invited ? [{email,role,disabled}] : [],
    primary:{primaryEmailAddress:{emailAddress:primaryEmail,verification:{status:verified?"verified":"unverified"}}},
  };
  const identity={isAuthenticated:authenticated,userId:authenticated?"fictional-account":undefined,sessionClaims:{email:identityEmail}};
  let observed,payload;
  const state={locals:{},set(){},status(c){ observed=c; return this; },json(p){payload=p; return this;}};
  await requireAccess({path:route,method,identity,get:()=>matchesOrigin?process.env.APP_ORIGIN:null}, state,()=>{observed=200;});
  assert.equal(observed,expected,JSON.stringify({options,payload}));
  checked++;
}
await check(200);
await check(200,{method:"HEAD"});
await check(200,{route:"/practice-imports"});
await check(401,{authenticated:false});
await check(403,{disabled:true});
await check(403,{invited:false});
await check(403,{verified:false});
await check(403,{primaryEmail:"not-invited@example.invalid"});
for (const [method,route] of [["POST","/hub"],["PUT","/practice-imports/declarations"],["POST","/practice-imports/package"],["PATCH","/auth/users/fictional"],["DELETE","/hub"],["GET","/hub/backup"],["GET","/hub/attachments"],["GET","/auth/users"]]) await check(403,{method,route});
await check(200,{identityEmail:owner,method:"POST",route:"/hub"});
await check(200,{role:"data_entry",method:"POST",route:"/session-records"});
await check(403,{role:"data_entry",route:"/hub"});
process.env.PRACTICE_AUDIT_VIEWER_ENABLED="false";
await check(403);
console.log(JSON.stringify({fictional:true,actualAuthorizationMiddleware:true,checks:checked}));
