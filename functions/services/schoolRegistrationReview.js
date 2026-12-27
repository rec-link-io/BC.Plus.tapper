'use strict';
const admin = require('../utils/firebase');
const schoolService = require('./school');
const sanitizeString = (v, max=1000) => String(v || '').replace(/[<>]/g,'').trim().slice(0,max);
const normalize = v => String(v || '').trim().toLowerCase();
const weights = { organisation:35, authority:45, identity:20 };

async function getApplication(id) {
  if (!id) throw new Error('Application ID is required.');
  const snap = await admin.db.ref(`schoolRegistrationApplications/${id}`).once('value');
  if (!snap.exists()) throw new Error('Registration application not found.');
  return snap.val();
}
async function audit(id, action, actor, detail) {
  const ref = admin.db.ref(`schoolRegistrationApplications/${id}/review/history`).push();
  await ref.set({ action, by:actor || 'super-admin', detail:detail || '', at:Date.now() });
}
function score(app) {
  const docs=Object.values(app.documents||{});
  const verified=new Set(docs.filter(d=>d.reviewStatus==='verified').map(d=>d.category));
  const organisation=verified.has('organisation')?35:0;
  const authority=verified.has('authority')?45:0;
  const identity=(verified.has('identity')&&verified.has('authorisation'))?20:0;
  return { organisation, authority, identity, total:organisation+authority+identity, threshold:Number(app.scores?.threshold)||75 };
}

module.exports = {
  list: async ({status}={}) => {
    const snap = await admin.db.ref('schoolRegistrationApplications').orderByChild('submittedAt').limitToLast(300).once('value');
    const rows=[];
    if (snap.exists()) snap.forEach(c=>{ const a=c.val()||{}; if (!status || a.status===status) rows.push({applicationId:c.key,schoolName:a.schoolName,adminName:a.adminName,adminEmail:a.adminEmail,state:a.state,status:a.status,stage:a.stage,submittedAt:a.submittedAt,updatedAt:a.updatedAt,scores:a.scores}); });
    rows.sort((a,b)=>(b.submittedAt||0)-(a.submittedAt||0));
    return { success:true, applications:rows };
  },
  get: async ({applicationId}) => {
    const a=await getApplication(applicationId);
    const docs=Object.entries(a.documents||{}).map(([id,d])=>({id,...d}));
    const {passwordHash,secretQuestions,documents:storedDocuments,...safe}=a;
    const verified = new Set(docs.filter(d=>d.reviewStatus==='verified').map(d=>d.category));
    safe.scores = { organisation:verified.has('organisation')?35:0, authority:verified.has('authority')?45:0, identity:(verified.has('identity')&&verified.has('authorisation'))?20:0, total:(verified.has('organisation')?35:0)+(verified.has('authority')?45:0)+((verified.has('identity')&&verified.has('authorisation'))?20:0), threshold:Number(a.scores?.threshold)||75 };
    return { success:true, application:safe, documents:docs };
  },
  setDocumentStatus: async ({applicationId,documentId,status,category,note},actor) => {
    if (!['verified','unverified','rejected'].includes(status)) throw new Error('Invalid document review status.');
    const a=await getApplication(applicationId);
    if (documentId) {
      const ref=admin.db.ref(`schoolRegistrationApplications/${applicationId}/documents/${documentId}`);
      const snap=await ref.once('value'); if(!snap.exists()) throw new Error('Document not found.');
      await ref.update({reviewStatus:status,reviewedAt:Date.now(),reviewedBy:actor||'super-admin',reviewNote:sanitizeString(note||'',500)});
    } else if (category && ['organisation','authority','identity','authorisation'].includes(category)) {
      await admin.db.ref(`schoolRegistrationApplications/${applicationId}/verification/${category}`).set(status==='verified'?'verified':status);
    } else throw new Error('A document or verification category is required.');
    await audit(applicationId,'document_review',actor,`${category||documentId}: ${status}`);
    const updatedApp=await getApplication(applicationId); const scores=score(updatedApp); const verified=scores.total>=scores.threshold;
    await admin.db.ref(`schoolRegistrationApplications/${applicationId}/scores`).set(scores);
    if(updatedApp.schoolId){
      const now=Date.now();
      const verificationRecord={schoolId:updatedApp.schoolId,status:verified?'verified':'pending',verified,score:scores.total,threshold:scores.threshold,weights:{organisation:35,authority:45,identity:20},updatedAt:now,reviewedBy:actor||'super-admin'};
      const updates={};updates[`schoolVerification/${updatedApp.schoolId}`]=verificationRecord;updates[`schools/${updatedApp.schoolId}/verified`]=verified;updates[`schools/${updatedApp.schoolId}/verificationStatus`]=verificationRecord.status;updates[`schools/${updatedApp.schoolId}/verificationScore`]=scores.total;updates[`schools/${updatedApp.schoolId}/verificationUpdatedAt`]=now;await admin.db.ref().update(updates);
    }
    return {success:true,scores,verified};
  },
  updateStatus: async ({applicationId,status,note},actor) => {
    if (!['rejected','more_information_required'].includes(status)) throw new Error('Unsupported application status.');
    const ref=admin.db.ref(`schoolRegistrationApplications/${applicationId}`); const a=await getApplication(applicationId);
    await ref.update({status,stage:status,adminNote:sanitizeString(note||'',1000),updatedAt:Date.now()});
    await audit(applicationId,status,actor,note);
    return {success:true};
  },
  approve: async ({applicationId,threshold},actor) => {
    const ref=admin.db.ref(`schoolRegistrationApplications/${applicationId}`); const a=await getApplication(applicationId);
    if (!['pending','more_information_required'].includes(a.status)) throw new Error('Only pending applications can be approved.');
    const docs=Object.values(a.documents||{});
    const requiredEvidence=['organisation','authority','identity','authorisation'];
    const uploadedCategories=new Set(docs.map(d=>d.category));
    if(requiredEvidence.some(category=>!uploadedCategories.has(category))) throw new Error('All four required evidence documents must be uploaded before registration approval.');
    const verifiedCategories=new Set(docs.filter(d=>d.reviewStatus==='verified').map(d=>d.category));
    const v=a.verification||{};
    // Explicitly verified documents are required for each evidence category.
    const orgOk=v.organisation==='verified' || verifiedCategories.has('organisation');
    const authOk=v.authority==='verified' || verifiedCategories.has('authority');
    const identityOk=(v.identity==='verified' || verifiedCategories.has('identity')) && (v.authorisation==='verified' || verifiedCategories.has('authorisation'));
    const current={organisation:orgOk?'verified':'pending',authority:authOk?'verified':'pending',identity:identityOk?'verified':'pending'};
    const scores={organisation:orgOk?35:0,authority:authOk?45:0,identity:identityOk?20:0,total:(orgOk?35:0)+(authOk?45:0)+(identityOk?20:0),threshold:Math.max(0,Math.min(100,Number(threshold)||Number(a.scores?.threshold)||75))};
    const badgeVerified=scores.total>=scores.threshold;
    const schoolId=require('../utils/helpers').generateSchoolId();
    const uid=a.googleUid || require('crypto').randomUUID();
    const now=Date.now(), trialExpiry=now+30*24*60*60*1000;
    const formData={...a,adminEmail:a.adminEmail,adminName:a.adminName,schoolName:a.schoolName,schoolType:a.schoolType,phone:a.phone,state:a.state,address:a.address,principalName:a.principalName,yearFounded:a.yearFounded,motto:a.motto,logoBase64:a.logoBase64,primaryColor:a.primaryColor,secondaryColor:a.secondaryColor,marketerId:a.marketerId,schoolTier:a.schoolTier,slug:a.slug};
    const school=schoolService.createSchoolRecord(schoolId,uid,formData,now,trialExpiry);
    school.status='active'; school.registered=true; school.verified=badgeVerified; school.verificationStatus=badgeVerified?'verified':'pending'; school.verificationScore=scores.total; school.verifiedAt=badgeVerified?now:null;
    let createdAuthUser=false;
    try {
      if(a.googleUid){
        let existingAuth=null;
        try{existingAuth=await admin.auth.getUser(uid);}catch(authErr){if(authErr.code!=='auth/user-not-found')throw authErr;}
        if(existingAuth && normalize(existingAuth.email)!==normalize(a.adminEmail)) throw new Error('The linked Google identity email no longer matches this application.');
        if(!existingAuth){await admin.auth.createUser({uid,email:a.adminEmail,displayName:a.adminName,emailVerified:true,disabled:false});createdAuthUser=true;}
      }else{
        await admin.auth.createUser({uid,email:a.adminEmail,displayName:a.adminName,emailVerified:false,disabled:false});
        createdAuthUser=true;
      }
      const updates={};
      updates[`schools/${schoolId}`]=school;
      updates[`schoolSettings/${schoolId}/policies`]={...require('./schoolPolicies').NEW_SCHOOL_POLICIES,updatedAt:now,updatedBy:'registration-approval'};
      updates[`schoolAdminAuth/${uid}`]={uid,schoolId,email:a.adminEmail,emailNormalized:normalize(a.adminEmail),passwordHash:a.passwordHash,secretQuestions:a.secretQuestions,createdAt:now,updatedAt:now,status:'active'};
      updates[`adminAccounts/${uid}`]={schoolId,email:a.adminEmail,createdAt:now,authType:a.googleUid?'google':'custom'};
      updates[`schoolRegistrationApplications/${applicationId}/status`]='approved';
      updates[`schoolRegistrationApplications/${applicationId}/stage`]='approved';
      updates[`schoolRegistrationApplications/${applicationId}/schoolId`]=schoolId;
      updates[`schoolRegistrationApplications/${applicationId}/approvedAt`]=now;
      updates[`schoolRegistrationApplications/${applicationId}/approvedBy`]=actor||'super-admin';
      updates[`schoolRegistrationApplications/${applicationId}/scores`]=scores;
      updates[`schoolRegistrationApplications/${applicationId}/verification`]={...v,...current,authorisation:identityOk?'verified':(v.authorisation||'pending')};
      updates[`schoolVerification/${schoolId}`]={schoolId,status:badgeVerified?'verified':'pending',verified:badgeVerified,score:scores.total,threshold:scores.threshold,weights:{organisation:35,authority:45,identity:20},createdAt:now,updatedAt:now};
      updates[`schoolRegistrationApplications/${applicationId}/updatedAt`]=now;
      await admin.db.ref().update(updates);
    } catch(err) { if(createdAuthUser){try { await admin.auth.deleteUser(uid); } catch(_){}} throw err; }
    await audit(applicationId,'approved',actor,`School ID ${schoolId}; verification score ${scores.total}%`);
    return {success:true,schoolId,score:scores.total,verified:badgeVerified,message:badgeVerified?'Application approved, school account activated and verification badge earned.':'Application approved and school account activated. Verification badge remains pending until the evidence score reaches the configured threshold.'};
  }
};
