'use strict';
const { db } = require('./utils/firebase');
const { success, error, badRequest, cors } = require('./utils/responses');
exports.handler=async event=>{
  require('./utils/cache').init(event);
 if(event.httpMethod==='OPTIONS')return cors();
 if(event.httpMethod!=='POST')return error('Method not allowed',405);
 let body={};try{body=JSON.parse(event.body||'{}')}catch{return badRequest('Invalid request body.')}
 const id=String(body.serialNumber||body.id||'').trim().toUpperCase();
 if(!/^TRN-[A-Z0-9]{6}-[A-Z0-9]{6}-[A-Z0-9]{4}$/.test(id))return error('Enter a valid transcript serial number.',400);
 const snap=await db.ref(`academicTranscripts/${id}`).once('value');
 if(!snap.exists())return error('No transcript was found for this serial number.',404);
 const r=snap.val()||{}; if(r.status==='revoked'||r.revoked===true)return error('This transcript has been revoked by the issuing school.',410); if(r.status!=='issued')return error('This transcript is not currently valid.',400);
 return success({transcript:{serialNumber:r.serialNumber,studentName:r.studentName,schoolName:r.schoolName,title:r.title,session:r.session,classLevel:r.classLevel,issueDate:r.issueDate,issuedAt:r.issuedAt,status:r.status,reissueOf:r.reissueOf||null}});
};
