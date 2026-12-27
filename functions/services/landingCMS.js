const {db,bucket}=require("../utils/firebase");
const crypto=require("crypto");

const ROOT="landingCMS/homepage";
const DEFAULT_EMPTY={version:1,overrides:{},images:{},sections:{},customSections:[],navigation:null,mobileNavigation:null,site:null,theme:null};

function cleanConfig(input){
  const d=input&&typeof input==="object"?input:{};
  return {
    version:1,
    overrides:d.overrides||{},
    images:d.images||{},
    sections:d.sections||{},
    customSections:Array.isArray(d.customSections)?d.customSections:[],
    navigation:d.navigation||null,
    mobileNavigation:d.mobileNavigation||null,
    site:d.site||null,
    theme:d.theme||null
  };
}
async function getNode(name){
  const snap=await db().ref(`${ROOT}/${name}`).once("value");
  return snap.exists()?snap.val():null;
}
async function getPublished(){return (await getNode("published"))||DEFAULT_EMPTY;}
async function getDraft(){return (await getNode("draft"))||DEFAULT_EMPTY;}

async function saveDraft(config,uid){
  const clean=cleanConfig(config);
  clean.updatedAt=Date.now(); clean.updatedBy=uid;
  await db().ref(`${ROOT}/draft`).set(clean);
  return clean;
}
async function publish(uid){
  const draft=await getDraft();
  draft.publishedAt=Date.now(); draft.publishedBy=uid;
  await db().ref(`${ROOT}/published`).set(draft);
  await audit("publish",uid,draft);
  return draft;
}
async function reset(uid){
  const root=db().ref(ROOT);
  const snap=await root.once("value");
  await root.update({draft:null,published:null});
  await audit("reset",uid,{hadData:snap.exists()});
  return DEFAULT_EMPTY;
}

async function uploadMedia(fileName,mimeType,base64,uid){
  if(!base64 || base64.length>8*1024*1024) throw new Error("Image is missing or too large");
  const safe=String(fileName||"image").replace(/[^a-zA-Z0-9._-]/g,"_");
  const path=`landingCMS/media/${Date.now()}_${crypto.randomBytes(5).toString("hex")}_${safe}`;
  const file=bucket().file(path);
  await file.save(Buffer.from(base64,"base64"),{metadata:{contentType:mimeType||"application/octet-stream",cacheControl:"public,max-age=31536000"}});
  try{await file.makePublic();return {url:`https://storage.googleapis.com/${bucket().name}/${encodeURIComponent(path).replace(/%2F/g,"/")}`,path};}
  catch(_){
    const [url]=await file.getSignedUrl({action:"read",expires:"03-09-2491"});
    return {url,path};
  }
}

async function audit(action,uid,data){
  const id=`${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
  await db().ref(`${ROOT}/audit/${id}`).set({
    action,uid,createdAt:Date.now(),
    summary:JSON.stringify(data).slice(0,4000)
  });
}
module.exports={getPublished,getDraft,saveDraft,publish,reset,uploadMedia,audit,DEFAULT_EMPTY};