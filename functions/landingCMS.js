const {auth,db}=require("./utils/firebase");
const {success,error}=require("./utils/responses");
const service=require("./services/landingCMS");

function body(event){
  try{return JSON.parse(event.body||"{}")}catch(_){return null}
}
async function getUser(event){
  const h=event.headers||{};
  const raw=h.authorization||h.Authorization||"";
  if(!raw.startsWith("Bearer "))throw new Error("Missing authorization token");
  return auth().verifyIdToken(raw.slice(7));
}
async function isAdmin(user){
  if(user.admin===true||user.superAdmin===true||user.role==="admin"||user.role==="superAdmin")return true;
  const env=(process.env.LANDING_CMS_ADMIN_EMAILS||"").split(",").map(x=>x.trim().toLowerCase()).filter(Boolean);
  if(user.email&&env.includes(user.email.toLowerCase()))return true;
  const [a,s]=await Promise.all([
    db().ref(`admins/${user.uid}`).once("value"),
    db().ref(`superAdmins/${user.uid}`).once("value")
  ]);
  return (a.exists()&&a.val()!==false)||(s.exists()&&s.val()!==false);
}

exports.handler=async event=>{
  require('./utils/cache').init(event);
  if(event.httpMethod==="OPTIONS")return {statusCode:204,headers:{"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"Content-Type, Authorization","Access-Control-Allow-Methods":"GET,POST,OPTIONS"}};
  try{
    const action=(event.queryStringParameters||{}).action || (body(event)||{}).action || "published";
    if(event.httpMethod==="GET" && action==="published")return success({config:await service.getPublished()});
    const user=await getUser(event);
    if(!(await isAdmin(user)))return error("Administrator access required",403,"FORBIDDEN");

    if(event.httpMethod==="GET" && action==="draft")return success({config:await service.getDraft()});
    if(event.httpMethod!=="POST")return error("POST required",405,"METHOD_NOT_ALLOWED");

    const b=body(event); if(!b)return error("Invalid JSON");
    if(action==="saveDraft")return success({config:await service.saveDraft(b.config,user.uid)});
    if(action==="publish")return success({config:await service.publish(user.uid)});
    if(action==="reset")return success({config:await service.reset(user.uid)});
    if(action==="uploadMedia"){
      const media=await service.uploadMedia(b.fileName,b.mimeType,b.base64,user.uid);
      return success({media});
    }
    return error("Unknown action",400,"UNKNOWN_ACTION");
  }catch(e){
    console.error("[landingCMS]",e);
    if(e.code==="auth/id-token-expired"||e.code==="auth/argument-error")return error("Authentication expired. Sign in again.",401,"UNAUTHORIZED");
    return error(e.message||"Server error",500,"SERVER_ERROR");
  }
};