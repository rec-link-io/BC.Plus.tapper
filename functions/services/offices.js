'use strict';
const { db } = require('../utils/firebase');
const crypto = require('crypto');
const { requireFields, sanitizeString } = require('../utils/validators');
const { logAudit } = require('./audit');
const catalog = require('./officeCatalog');
const OFFICE_TYPES = catalog.OFFICE_TYPES;
function makeKey(){const chars='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';let s='';for(let i=0;i<16;i++)s+=chars[crypto.randomInt(chars.length)];return s;}
const VICE_MODES=['both','single','split'];
async function getStructure(school){
  const v=(await db.ref(`schoolStructure/${school.id}`).once('value')).val()||{};
  const viceMode=VICE_MODES.includes(v.viceMode)?v.viceMode:'both';
  const disabledOffices=(Array.isArray(v.disabledOffices)?v.disabledOffices:Object.keys(v.disabledOffices||{})).filter(t=>OFFICE_TYPES[t]);
  return {viceMode,disabledOffices,updatedAt:v.updatedAt||null,updatedBy:v.updatedBy||''};
}
async function structure(school){const st=await getStructure(school);return {success:true,structure:st,catalogue:catalog.catalogue(st),layers:catalog.LAYERS};}
async function saveStructure(school,d,actor){
  const viceMode=VICE_MODES.includes(d.viceMode)?d.viceMode:'both';
  const disabled=[...new Set((Array.isArray(d.disabledOffices)?d.disabledOffices:[]).map(String).filter(t=>OFFICE_TYPES[t]&&catalog.OFFICES[t].optional))];
  // An office that already has active accounts cannot be switched off underneath its staff.
  const snap=await db.ref(`schoolOffices/${school.id}`).once('value');const active={};
  if(snap.exists())snap.forEach(g=>g.forEach(c=>{if((c.val()||{}).status==='active')active[g.key]=(active[g.key]||0)+1;}));
  const blocked=disabled.filter(t=>active[t]);
  if(blocked.length)throw new Error(`${blocked.map(t=>OFFICE_TYPES[t]).join(', ')} still ${blocked.length===1?'has':'have'} active accounts. Suspend or delete those accounts first.`);
  if(viceMode==='single'&&(active.vice_principal_academics||active.vice_principal_admin))throw new Error('Vice Principal (Academics/Administration) accounts are active. Suspend or delete them before choosing a single Vice Principal.');
  if(viceMode==='split'&&active.vice_principal)throw new Error('A general Vice Principal account is active. Suspend or delete it before choosing two Vice Principals.');
  const row={viceMode,disabledOffices:disabled,updatedAt:Date.now(),updatedBy:actor||'School Admin'};
  await db.ref(`schoolStructure/${school.id}`).set(row);
  await logAudit(school.id,'Office structure updated',`Vice Principals: ${viceMode}; optional offices off: ${disabled.length}`,actor||'School Admin',{actorName:actor||'School Admin',actorRole:'school_admin'});
  return structure(school);
}
async function assertEnabled(school,type){
  const st=await getStructure(school),entry=catalog.catalogue(st).find(c=>c.type===type);
  if(entry&&!entry.enabled){
    if(type==='vice_principal')throw new Error('This school uses two Vice Principals (Academics and Administration). Change Office structure to add a single Vice Principal.');
    if(type==='vice_principal_academics'||type==='vice_principal_admin')throw new Error('This school uses a single Vice Principal. Change Office structure to add Academics/Administration Vice Principals.');
    throw new Error(`${OFFICE_TYPES[type]} is switched off for this school. Turn it on in Office structure first.`);
  }
}
async function create(school,d,actor){
  requireFields(d,['officeType','fullName']); const type=String(d.officeType);
  if(!OFFICE_TYPES[type])throw new Error('Invalid office type.');
  await assertEnabled(school,type);
  const fullName=sanitizeString(d.fullName,120), phone=sanitizeString(d.phone||'',30);
  const id=`${type.toUpperCase().replace(/[^A-Z]/g,'').slice(0,5)}${Date.now().toString(36).toUpperCase()}`;
  const row={id,schoolId:school.id,officeType:type,officeName:OFFICE_TYPES[type],fullName,phone,accessKey:makeKey(),status:'active',createdAt:Date.now(),createdBy:actor||'School Admin'};
  if(type==='hod'){
    if(d.departmentId!==undefined)row.departmentId=sanitizeString(d.departmentId,80);
    if(d.departmentName!==undefined)row.departmentName=sanitizeString(d.departmentName,100);
    if(Array.isArray(d.assignedSubjectIds))row.assignedSubjectIds=d.assignedSubjectIds.map(x=>sanitizeString(x,80)).filter(Boolean);
    if(Array.isArray(d.assignedClassIds))row.assignedClassIds=d.assignedClassIds.map(x=>sanitizeString(x,80)).filter(Boolean);
  }
  await db.ref(`schoolOffices/${school.id}/${type}/${id}`).set(row);
  await logAudit(school.id,'Office account created',`${row.officeName}: ${fullName}`,actor||'School Admin',{office:type,officeName:row.officeName,actorName:actor||'School Admin',actorRole:'school_admin',entityId:id,officeAccountId:id,metadata:{staffName:fullName}});
  return {success:true,office:row};
}
async function list(school){const snap=await db.ref(`schoolOffices/${school.id}`).once('value');const offices=[];if(snap.exists())snap.forEach(group=>group.forEach(c=>{const v=c.val()||{};if(v.status!=='deleted'){const safe={id:c.key,...v};delete safe.accessKey;delete safe.password;offices.push(safe);}}));offices.sort((a,b)=>a.fullName.localeCompare(b.fullName,undefined,{sensitivity:'base'}));const st=await getStructure(school);return {success:true,offices,officeTypes:OFFICE_TYPES,structure:st,catalogue:catalog.catalogue(st),layers:catalog.LAYERS};}
async function operationsOverview(school){
  const [officeResult,attendanceSnap,auditSnap]=await Promise.all([
    list(school),
    db.ref(`officeAttendance/${school.id}/${new Date().toISOString().slice(0,10)}`).once('value'),
    db.ref('auditLogs').orderByChild('schoolId').equalTo(school.id).once('value')
  ]);
  const offices=officeResult.offices;
  const dayStart=Date.parse(new Date().toISOString().slice(0,10));const counts={total:offices.length,active:0,suspended:0,neverSignedIn:0,signedInToday:0};
  offices.forEach(o=>{if(o.status==='active')counts.active++;if(o.status==='suspended')counts.suspended++;if(!o.lastLoginAt)counts.neverSignedIn++;if(Number(o.lastLoginAt||0)>=dayStart)counts.signedInToday++;});
  const attendance=[];if(attendanceSnap.exists())attendanceSnap.forEach(c=>attendance.push({id:c.key,...(c.val()||{})}));
  const clockedIn=attendance.filter(x=>x.clockIn&&!x.clockOut).length;
  const activity=[];if(auditSnap.exists())auditSnap.forEach(c=>{const row=c.val()||{};if(row.office||row.actorRole==='teacher'||row.actorRole==='bursar')activity.push({id:c.key,action:row.action||'Activity',detail:row.detail||'',office:row.officeName||row.office||row.actorRole||'',actorName:row.actorName||row.user||'',timestamp:Number(row.timestamp||0),entityId:row.entityId||''});});
  activity.sort((a,b)=>b.timestamp-a.timestamp);
  return {success:true,counts:{...counts,clockedIn,clockedOut:attendance.filter(x=>x.clockIn&&x.clockOut).length},offices:offices.length,byOffice:Object.keys(OFFICE_TYPES).map(type=>({type,label:OFFICE_TYPES[type],layer:catalog.OFFICES[type].layer,layerLabel:catalog.LAYERS[catalog.OFFICES[type].layer],total:offices.filter(o=>o.officeType===type).length,active:offices.filter(o=>o.officeType===type&&o.status==='active').length})),recentActivity:activity.slice(0,40),attendance};
}
async function update(school,d,actor){requireFields(d,['officeType','officeId']);if(!OFFICE_TYPES[d.officeType])throw new Error('Invalid office type.');const ref=db.ref(`schoolOffices/${school.id}/${d.officeType}/${d.officeId}`),snap=await ref.once('value');if(!snap.exists())throw new Error('Office account not found.');const patch={updatedAt:Date.now()};if(d.fullName!==undefined)patch.fullName=sanitizeString(d.fullName,120);if(d.phone!==undefined)patch.phone=sanitizeString(d.phone,30);if(d.status!==undefined&&['active','suspended','deleted'].includes(d.status))patch.status=d.status;if(d.regenerateKey)patch.accessKey=makeKey();if(d.officeType==='hod'){if(d.departmentId!==undefined)patch.departmentId=sanitizeString(d.departmentId,80);if(d.departmentName!==undefined)patch.departmentName=sanitizeString(d.departmentName,100);if(Array.isArray(d.assignedSubjectIds))patch.assignedSubjectIds=d.assignedSubjectIds.map(x=>sanitizeString(x,80)).filter(Boolean);if(Array.isArray(d.assignedClassIds))patch.assignedClassIds=d.assignedClassIds.map(x=>sanitizeString(x,80)).filter(Boolean);}await ref.update(patch);const updated=(await ref.once('value')).val();const auditChanges={...patch};delete auditChanges.accessKey;await logAudit(school.id,'Office account updated',`${OFFICE_TYPES[d.officeType]}: ${d.officeId}`,actor||'School Admin',{office:d.officeType,officeName:OFFICE_TYPES[d.officeType],actorName:actor||'School Admin',actorRole:'school_admin',entityId:d.officeId,officeAccountId:d.officeId,metadata:{changes:auditChanges,accessKeyRegenerated:!!d.regenerateKey}});const safeOffice={...updated};delete safeOffice.accessKey;delete safeOffice.password;if(d.regenerateKey)safeOffice.accessKey=updated.accessKey;return {success:true,office:safeOffice};}
async function login(uid,d){requireFields(d,['schoolId','officeType','officeId','accessKey']);const schoolId=sanitizeString(d.schoolId,40).toUpperCase(),type=String(d.officeType),id=sanitizeString(d.officeId,60).toUpperCase();if(!OFFICE_TYPES[type])throw new Error('Invalid office type.');const snap=await db.ref(`schoolOffices/${schoolId}/${type}/${id}`).once('value');if(!snap.exists())throw new Error('Office account not found.');const row=snap.val();if(row.status!=='active')throw new Error('This office account is inactive.');if(String(row.accessKey||'').toUpperCase()!==String(d.accessKey).trim().toUpperCase())throw new Error('Invalid access key.');const loginAt=Date.now();await db.ref(`schoolOffices/${schoolId}/${type}/${id}`).update({lastLoginAt:loginAt});const session={uid,schoolId,officeType:type,officeId:id,role:'office',fullName:row.fullName,officeName:row.officeName,loginAt};await db.ref(`officeSessions/${uid}`).set(session);await logAudit(schoolId,'Office signed in',`${row.fullName} signed in`,row.fullName,{office:type,officeName:row.officeName,actorName:row.fullName,actorRole:type,entityId:id,officeAccountId:id});return {success:true,session};}
async function clock(school,actor,mode){const now=Date.now(),day=new Date(now).toISOString().slice(0,10),ref=db.ref(`officeAttendance/${school.id}/${day}/${actor.id}`),snap=await ref.once('value'),old=snap.val()||{};if(mode==='in'){if(old.clockIn&&!old.clockOut)throw new Error('You are already clocked in. Clock out before starting another session.');const row={staffId:actor.id,staffName:actor.fullName,office:actor.officeType,officeName:OFFICE_TYPES[actor.officeType]||actor.officeType,clockIn:now,clockOut:null,updatedAt:now};await ref.set(row);await logAudit(school.id,'Office clock-in',`${row.staffName} clocked in`,row.staffName,{office:actor.officeType,officeName:row.officeName,actorName:row.staffName,actorRole:actor.officeType,entityId:actor.id,officeAccountId:actor.id});return {success:true,record:row};}if(!old.clockIn||old.clockOut)throw new Error('No active clock-in session was found.');await ref.update({clockOut:now,updatedAt:now});const row={...old,clockOut:now};await logAudit(school.id,'Office clock-out',`${actor.fullName} clocked out`,actor.fullName,{office:actor.officeType,officeName:OFFICE_TYPES[actor.officeType]||actor.officeType,actorName:actor.fullName,actorRole:actor.officeType,entityId:actor.id,officeAccountId:actor.id});return {success:true,record:row};}
async function signIns(school){const snap=await db.ref('auditLogs').orderByChild('schoolId').equalTo(school.id).once('value');const latest={};if(snap.exists())snap.forEach(c=>{const v=c.val()||{};if(v.action!=='Office signed in')return;const key=`${v.office||''}:${v.entityId||v.actorName||v.userEmail||''}`;if(!latest[key]||Number(v.timestamp||0)>Number(latest[key].timestamp||0))latest[key]={id:c.key,...v};});const records=Object.values(latest).sort((a,b)=>Number(b.timestamp||0)-Number(a.timestamp||0));return {success:true,records};}
async function attendance(school,d={}){const start=d.date||new Date().toISOString().slice(0,10);const snap=await db.ref(`officeAttendance/${school.id}/${start}`).once('value'),records=[];if(snap.exists())snap.forEach(c=>records.push({id:c.key,...c.val()}));records.sort((a,b)=>(a.staffName||'').localeCompare(b.staffName||'',undefined,{sensitivity:'base'}));return {success:true,date:start,records};}
module.exports={OFFICE_TYPES,create,list,update,login,clock,attendance,signIns,operationsOverview,structure,saveStructure,getStructure};
