/* These links change the local display only. A recorded origin always wins. */
window.createOrigins = ({store,lanes}) => {
  const pref = 'relay.originLinks.v1';
  const key = d => JSON.stringify([d.id, window.__TAURI__ ? d.started_at : 0]);
  const brief = id => {
    const v=String(id || '').replace(/^local_/,'');
    return v.length>10 ? v.slice(0,4)+'…'+v.slice(-5) : v;
  };
  const stamp = d => new Date(d.started_at).toTimeString().slice(0,8);
  let chosen = new Map();
  try {
    const pairs=JSON.parse(store.get(pref) || '[]');
    chosen=new Map(pairs.slice(-128).filter(p=>Array.isArray(p) && p.length===2 && p.every(v=>typeof v==='string')));
  } catch { /* Ignore corrupt view settings. */ }

  function assign(d,id) {
    chosen.delete(key(d));
    if (id) chosen.set(key(d),id);
    if (chosen.size>128) chosen.delete(chosen.keys().next().value);
    store.set(pref,JSON.stringify([...chosen]));
  }
  function project(s) {
    const leads = new Map(s.leads.map(l=>[l.id,l]));
    const channels = new Map((s.channels || []).map(r=>[r.id,r]));
    const extra = new Map(), sources = new Map();
    function resolve(d) {
      const r=channels.get(d.id);
      const recorded=s.origin_sessions?.[d.id] || r?.source_id || (!s.origin_sessions && d.from_lead);
      const manual=!recorded && chosen.get(key(d));
      const sid=recorded || manual || d.from_lead;
      const l=leads.get(sid);
      if (l) return {id:l.id,title:l.title,manual:!!manual};
      if (sid) {
        const hint = d.from_hint?.endsWith(' · 꺼진 세션') ? d.from_hint.slice(0,-' · 꺼진 세션'.length) : '';
        const title=r?.source_title || hint || '이전 세션 · '+brief(sid);
        return {id:'past:'+sid, title, manual:!!manual, model:[manual?'직접 연결':'이전 세션',brief(sid)].join(' · ')};
      }
      const reason=d.from_hint?.replace(/ 폴더 세션 (\d+)개 중 하나$/, ' · 같은 폴더에 세션 $1개') ||
        (d.state==='queued' ? '대기 중 · 요청 세션 기록 없음' : '요청 기록에 세션 ID 없음');
      const service=lanes[d.lane]?.label || ({cos:'COS',ais:'AIS',ds:'딥시크',api:'API'})[d.channel];
      return {id:'unlinked:'+d.id,title:service+' · '+stamp(d),model:reason,unlinked:true,service};
    }
    const found=s.dispatches.map(resolve);
    // Several jobs of one lane without a known sender share a row; each can still be linked on its own.
    const loose=new Map();
    s.dispatches.forEach((d,i)=>{ if (found[i].unlinked) loose.set(d.lane,(loose.get(d.lane) || 0)+1); });
    const dispatches=s.dispatches.map((d,i)=>{
      let src=found[i];
      const n=src.unlinked ? loose.get(d.lane) : 0;
      if (n>1) src={...src,id:'unlinked:'+d.lane,jobs:n};
      sources.set(d.id,src);
      if (!leads.has(src.id)) extra.set(src.id,{...src,...(n>1 ? {title:'요청 세션 미확인',model:src.service+' '+n+'건'} : {}),isOrigin:true,steps:[],state:'unknown',vendor:src.unlinked?'unknown':'past'});
      return {...d,from_lead:src.id,origin:src};
    });
    const history=(s.channels || []).map(r=>({...r,origin:sources.get(r.id) || resolve(r)}));
    return {...s,channels:history,dispatches,sourceRows:[...extra.values()]};
  }
  function controls(box,jobs,leads,change) {
    const choices=leads.map(l=>[l.id,l.title+' · '+brief(l.id)]);
    for (const job of jobs) {
      const o=job.origin;
      if (!o || (!o.manual && !o.unlinked)) continue;
      const group=document.createElement('div');
      group.className='origin-link';
      const label=document.createElement('strong');
      label.textContent=o.manual?'직접 연결 · '+o.title:'표시할 세션 선택';
      const note=document.createElement('small');
      const row=document.createElement('div');
      const save=document.createElement('button');
      save.className='sbtn'; save.type='button';
      if (o.manual) {
        save.textContent='연결 해제';
        save.onclick=()=>change(job,'');
      } else if (choices.length) {
        const select=document.createElement('select');
        select.setAttribute('aria-label','표시할 세션 선택');
        select.add(new Option('세션을 선택하세요',''));
        for (const [id,title] of choices) select.add(new Option(title,id));
        select.onchange=()=>{save.disabled=!select.value;};
        row.append(select);
        save.disabled=true; save.textContent='연결';
        save.onclick=()=>{if (select.value) change(job,select.value);};
      }
      note.textContent=(job.dest?.label || job.model)+' · '+stamp(job)+'\n'+
        (!o.manual && !choices.length ? '연결할 세션이 열려 있지 않습니다.' : '화면에만 표시하며 배정은 유지합니다.');
      if (o.manual || choices.length) row.append(save);
      group.append(label,note,row);
      box.append(group);
    }
  }
  return {assign,project,controls};
};
