(function(){
  'use strict';
  if(window.SCDialog) return;
  const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  let active=null;
  function ensure(){
    if(document.getElementById('sc-dialog-root')) return;
    const style=document.createElement('style');
    style.id='sc-dialog-style';
    style.textContent=`#sc-dialog-root{position:fixed;inset:0;z-index:2147483000;display:none;align-items:center;justify-content:center;padding:18px;background:rgba(5,10,20,.72);backdrop-filter:blur(8px)}#sc-dialog-root.open{display:flex}.sc-dialog-card{width:min(460px,100%);background:var(--card,#101722);color:var(--text,#fff);border:1px solid rgba(255,255,255,.12);border-radius:20px;box-shadow:0 24px 80px rgba(0,0,0,.45);overflow:hidden}.sc-dialog-brand{padding:18px 20px 0;color:var(--primary,#5b7cff);font-size:10px;font-weight:900;letter-spacing:1.4px}.sc-dialog-head{padding:7px 20px 8px;font-weight:800;font-size:18px}.sc-dialog-body{padding:8px 20px 18px;color:var(--text2,#aab4c3);line-height:1.5;white-space:pre-wrap;word-break:break-word}.sc-dialog-input{width:100%;box-sizing:border-box;margin-top:12px;padding:12px 13px;border-radius:12px;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.06);color:inherit;outline:none}.sc-dialog-actions{display:flex;gap:10px;justify-content:flex-end;padding:14px 20px 20px}.sc-dialog-btn{border:0;border-radius:12px;padding:11px 17px;font-weight:800;cursor:pointer}.sc-dialog-cancel{background:rgba(255,255,255,.09);color:inherit}.sc-dialog-ok{background:var(--primary,#5b7cff);color:#fff}.sc-dialog-danger{background:#d9485f;color:#fff}`;
    document.head.appendChild(style);
    const root=document.createElement('div'); root.id='sc-dialog-root';
    root.innerHTML='<div class="sc-dialog-card" role="dialog" aria-modal="true"><div class="sc-dialog-brand">TRUSTRECORD · SCHOOLCORE</div><div class="sc-dialog-head" id="sc-dialog-title"></div><div class="sc-dialog-body" id="sc-dialog-body"></div><div class="sc-dialog-actions" id="sc-dialog-actions"></div></div>';
    document.body.appendChild(root);
  }
  function close(value){ if(!active)return; const a=active; active=null; const root=document.getElementById('sc-dialog-root'); if(root)root.classList.remove('open'); document.removeEventListener('keydown',a.keyHandler); a.resolve(value); }
  function open(opts={}){
    ensure();
    return new Promise(resolve=>{
      const root=document.getElementById('sc-dialog-root'), title=document.getElementById('sc-dialog-title'), body=document.getElementById('sc-dialog-body'), actions=document.getElementById('sc-dialog-actions');
      title.textContent=opts.title||'My School'; body.textContent=opts.message||''; actions.innerHTML='';
      let input=null;
      if(opts.input){ input=document.createElement('input'); input.className='sc-dialog-input'; input.type=opts.inputType||'text'; input.placeholder=opts.placeholder||''; input.value=opts.value??''; input.autocomplete='off'; body.appendChild(input); }
      if(opts.cancel!==false){ const b=document.createElement('button'); b.className='sc-dialog-btn sc-dialog-cancel'; b.textContent=opts.cancelText||'Cancel'; b.onclick=()=>close(opts.type==='prompt'?null:false); actions.appendChild(b); }
      const ok=document.createElement('button'); ok.className='sc-dialog-btn '+(opts.danger?'sc-dialog-danger':'sc-dialog-ok'); ok.textContent=opts.okText||'OK'; ok.onclick=()=>close(opts.type==='prompt'?(input?input.value:''):true); actions.appendChild(ok);
      active={resolve,keyHandler:e=>{if(e.key==='Escape'){e.preventDefault();close(opts.type==='prompt'?null:false)} if(e.key==='Enter'&&opts.type==='prompt'){e.preventDefault();ok.click()}}};
      document.addEventListener('keydown',active.keyHandler); root.classList.add('open'); setTimeout(()=>input?input.focus():ok.focus(),0);
    });
  }
  window.SCDialog={
    alert:(message,title='Notice')=>open({title,message,okText:'OK',cancel:false}),
    confirm:(message,title='Please confirm',danger=false)=>open({title,message,okText:'Continue',cancelText:'Cancel',danger,type:'confirm'}),
    doubleConfirm:async(message,title='Final confirmation')=>{
      const first=await open({
        title,
        message,
        okText:'Continue',
        cancelText:'Cancel',
        danger:true,
        type:'confirm'
      });
      if(!first) return false;
      const second=await open({
        title:'Final confirmation',
        message:'This action cannot be undone. Please confirm one more time that you want to continue.\n\n'+message,
        okText:'Yes, delete',
        cancelText:'Cancel',
        danger:true,
        type:'confirm'
      });
      return !!second;
    },
    prompt:(message,value='',title='Enter information',inputType='text')=>open({title,message,value,input:true,inputType,okText:'Continue',type:'prompt'})
  };
})();
