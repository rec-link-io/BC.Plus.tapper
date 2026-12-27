(function(){
  'use strict';
  const styleId='sc-table-search-style';
  if(!document.getElementById(styleId)){
    const st=document.createElement('style');st.id=styleId;st.textContent=`.sc-table-search{display:flex;align-items:center;gap:8px;margin:8px 0 10px;padding:0 2px}.sc-table-search input{width:100%;max-width:360px;min-width:0;padding:9px 12px;border:1px solid var(--border2, #ccc);border-radius:9px;background:var(--bg4, #fff);color:var(--text, #222);font:inherit;font-size:12px;outline:none}.sc-table-search input:focus{border-color:var(--P, #5B6EF5);box-shadow:0 0 0 3px rgba(91,110,245,.12)}.sc-table-search small{font-size:10px;color:var(--text3, #777)}@media(max-width:600px){.sc-table-search input{max-width:none}}`;
    document.head.appendChild(st);
  }
  function install(table){
    if(!table || table.dataset.scSearchReady==='1' || !table.querySelector('tbody'))return;
    table.dataset.scSearchReady='1';
    const bar=document.createElement('div');bar.className='sc-table-search';
    const input=document.createElement('input');input.type='search';input.autocomplete='off';input.setAttribute('aria-label','Search this table');
    input.placeholder='Search this list…';
    const count=document.createElement('small');count.textContent='';bar.append(input,count);
    table.parentNode.insertBefore(bar,table);
    const tbody=table.querySelector('tbody');
    function apply(){
      const q=input.value.trim().toLocaleLowerCase();let shown=0,total=0;
      Array.from(tbody.rows).forEach(row=>{
        total++;
        const isEmpty=row.querySelector('.empty-state,.empty') || row.cells.length===1 && Number(row.cells[0].getAttribute('colspan')||0)>0;
        if(isEmpty){row.style.display='';return;}
        const match=!q || (row.innerText||row.textContent||'').toLocaleLowerCase().includes(q);
        row.style.display=match?'':'none';if(match)shown++;
      });
      count.textContent=q?`${shown} of ${total} rows`:'';
    }
    input.addEventListener('input',apply);
    const observer=new MutationObserver(apply);observer.observe(tbody,{childList:true,subtree:true,characterData:true});
    apply();
  }
  function scan(){document.querySelectorAll('table').forEach(install);}
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',scan);else scan();
  const pageObserver=new MutationObserver(scan);pageObserver.observe(document.documentElement,{childList:true,subtree:true});
})();
