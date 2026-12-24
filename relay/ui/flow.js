/* The three columns share one coordinate space. A link always represents an observed dispatch. */
window.createRelayFlow = function createRelayFlow({ root, esc, markSVG, destMark, icon, lanes, leadLine, leadMeta, age, select }) {
  const canvas = root.querySelector('#canvas');
  const lines = root.querySelector('#paths');
  const items = new Map();
  let links = [], selection = '', pointer = '', pathSignature = '';
  let previous=null, previousFilter='';
  const label = {busy:'모델 혼잡',denied:'권한 거절',truncated:'응답 잘림',timeout:'시간 초과',unknown:'결과 미확인',running:'실행 중',queued:'대기 중',done:'완료',failed:'실패',lost:'연결 끊김',quota_stopped:'한도 소진'};
  const color = k => `var(--${(lanes[k] || lanes.other).color})`;
  const nodeKey = (type,id) => type + ':' + id;
  const stateName = (d, stale) => stale && d.state === 'running' ? '확인 중단' : label[d.state] || '기록 확인';
  const related = (key, link) => key === link.left || key === link.right || key === link.middle;
  function emphasize() {
    const focus = pointer || selection;
    const active = new Set([focus]);
    for (const link of links) {
      const hot = !!focus && related(focus, link);
      if (hot) [link.left,link.middle,link.right].forEach(k => active.add(k));
      link.el.classList.toggle('hot', hot);
      link.el.classList.toggle('dim', !!focus && !hot);
    }
    for (const [key, item] of items) {
      item.classList.toggle('dim', !!focus && !active.has(key));
      item.classList.toggle('related', !!focus && active.has(key));
      item.setAttribute('aria-pressed', String(key === selection));
    }
  }
  canvas.addEventListener('pointerover', e => {
    const k = e.target.closest('.f-node')?.dataset.key || '';
    if (pointer !== k) { pointer = k; emphasize(); }
  });
  canvas.addEventListener('pointerleave', () => { pointer = ''; emphasize(); });
  canvas.addEventListener('focusin', e => { pointer = e.target.closest('.f-node')?.dataset.key || ''; emphasize(); });
  canvas.addEventListener('focusout', () => { pointer = ''; emphasize(); });
  canvas.addEventListener('click', e => {
    const b = e.target.closest('.f-node');
    if (b) select(b.dataset.key);
  });
  const pending = root.querySelector('#next-unlinked');
  let unlinked = [];
  pending.addEventListener('click',()=>{
    if (!unlinked.length) return;
    const key=unlinked[(unlinked.indexOf(selection)+1)%unlinked.length];
    if (key!==selection) select(key);
    items.get(key)?.scrollIntoView({block:'nearest'});
  });
  function render({list, dispatches, accounts, meters, selected, filter, stale, compact, now}) {
    const workers = new Map(accounts.map(a => ['cw:'+a.name,a]));
    const sender = d => d.from_lead;
    const ds = dispatches.filter(d => filter === 'workers' ? workers.has(d.dest.key) :
      filter !== 'active' || ['running','queued'].includes(d.state));
    const seenLeads = new Set(ds.map(sender));
    const left = list.filter(l => filter === 'all' || seenLeads.has(l.id) ||
      (filter === 'active' && ['working','needs_input'].includes(l.state)));
    const dests = new Map();
    for (const [key,a] of workers) {
      if (filter !== 'active') dests.set(key,{key,label:a.name,vendor:'claude',lane:'claude_worker'});
    }
    for (const d of ds) dests.set(d.dest.key,d.dest);
    const laneKeys = [...new Set(ds.map(d => d.lane))].sort((a,b) => {
      const first = k => [...dests.values()].findIndex(d => d.lane === k);
      return first(a) - first(b);
    });
    const rows = Math.max(1,left.length,laneKeys.length,dests.size);
    const available = Math.min(900,(screen.availHeight || 900)-6) - 168;
    const step = compact ? 47 : Math.max(48,Math.min(56,Math.floor(available/rows)));
    const height = Math.max(320,rows*step + 22);
    canvas.style.height = height + 'px';
    canvas.classList.toggle('compact',step < 51);
    const locations = new Map();
    const linked = new Set(ds.map(d=>d.dest.key));
    function put(type, id, i, total, html, title, tint, status) {
      const key = nodeKey(type,id);
      const y = Math.round(10000*(11+(height-22)*(i+.5)/total)/height)/10;
      locations.set(key,y);
      let n = items.get(key);
      if (!n) {
        n = document.createElement('button');
        n.type = 'button'; n.className = 'f-node '+type;
        n.dataset.key = key; items.set(key,n); canvas.append(n);
      }
      n.style.top = y/10 + '%'; n.style.setProperty('--tone',tint);
      n.dataset.state = status || '';
      n.classList.toggle('unlinked',type==='dest' && !linked.has(id) || type==='lead' && !seenLeads.has(id));
      if (n._markup !== html) { n._markup = html; n.innerHTML = html; }
      n.title = title; n.setAttribute('aria-label',title);
    }
    function row(mark, title, line, meta, tag='') {
      return `<span class="f-mark">${markSVG(mark,16)}</span><span class="f-label"><strong>${esc(title)}</strong><small>${esc(line)}</small></span><span class="f-end">${tag}<span>${esc(meta)}</span></span>`;
    }
    left.forEach((l,i) => {
      const working = l.state === 'working';
      const note = l.isOrigin ? l.model : stale && working ? '마지막 상태 · 확인 중단' : leadLine(l,now).text;
      const status = stale && working ? 'idle' : l.state;
      const time = working && !stale && (l.busy_since || l.activity?.started_at || l.updated_at);
      const meta = time ? age(time,now) : status === 'stopped' ? '중단' : l.unlinked ? '연결' : '';
      put('lead',l.id,i,left.length,row(l.vendor,l.title,note,meta,'<i></i>'),[l.title,l.isOrigin ? null : leadMeta(l),note].filter(Boolean).join(' · '),
        'var(--'+({claude:'claude',google:'google',openai:'openai'}[l.vendor] || 'muted')+')',status);
      const clock = items.get(nodeKey('lead',l.id)).querySelector('.f-end span');
      if (time) clock.dataset.since = String(time); else delete clock.dataset.since;
    });
    laneKeys.forEach((key,i) => {
      const lane = lanes[key] || lanes.other;
      const jobs = ds.filter(d=>d.lane === key);
      put('lane',key,i,laneKeys.length,`${markSVG(lane.mk,14)}<strong>${esc(lane.label)}</strong><span>${jobs.length}</span>`,lane.label+' · 작업 '+jobs.length+'건',color(key),'');
    });
    const meterByKey = new Map(meters.map(m=>[m.dest_key,m]));
    [...dests.values()].forEach((dest,i) => {
      const a = workers.get(dest.key);
      const jobs = ds.filter(d => d.dest.key === dest.key);
      const latest = jobs.find(d => d.state === 'running') || jobs.find(d=>d.state==='queued') ||
        jobs.reduce((last,d)=> !last || (d.ended_at||d.started_at) > (last.ended_at||last.started_at) ? d : last,null);
      const m = meterByKey.get(dest.key);
      const title = a?.alias || a?.name || dest.label;
      const state = latest ? stateName(latest,stale) : a?.status_unknown ? '상태 미확인' : a?.logging_in ? '로그인 중' : a?.busy ? '사용 중' : '대기';
      const line = [state,latest?.task || a?.summary || m?.label].filter(Boolean).join(' · ');
      const meta = a ? (a.excluded ? '배정 제외' : a.dispatch_rank ? String(a.dispatch_rank).padStart(2,'0')+'순위' : '확인 중') : (latest?.model && latest.lane!=='ais' && !title.includes(latest.model) ? latest.model : '');
      const flag = a?.is_default ? '<b>다음 배정</b>' : '';
      put('dest',dest.key,i,dests.size,row(destMark(dest),title,line,meta,flag),[title,a?.name !== title && a?.name,line,meta].filter(Boolean).join(' · '),color(dest.lane),a?.excluded ? 'excluded' : latest?.state || '');
    });
    for (const [key,n] of items) if (!locations.has(key)) { n.remove(); items.delete(key); }
    const edges = new Map();
    for (const d of ds) {
      const left = nodeKey('lead',sender(d)), middle = nodeKey('lane',d.lane), right = nodeKey('dest',d.dest.key);
      if (!locations.has(left)) continue;
      const id = JSON.stringify([left,middle,right]);
      if (!edges.has(id) || d.state === 'running') edges.set(id,{id,left,middle,right,lane:d.lane,state:d.state});
    }
    const trace = [...edges.values()];
    const signature = JSON.stringify([height,[...locations],trace,stale]);
    if (signature !== pathSignature) {
      pathSignature=signature;
      const prior=new Map(links.map(link=>[link.id,link.el]));
      lines.setAttribute('viewBox','0 0 400 1000');
      links=trace.map(t=>{
        const a=locations.get(t.left), b=locations.get(t.middle), c=locations.get(t.right);
        const path=`M0 ${a} C78 ${a} 80 ${b} 158 ${b} H242 C320 ${b} 322 ${c} 400 ${c}`;
        let g=prior.get(t.id);
        if (!g) {
          g=document.createElementNS(lines.namespaceURI,'g');
          g.style.setProperty('--tone',color(t.lane));
          g.innerHTML='<path class="thread-base" vector-effect="non-scaling-stroke" pathLength="100"/>';
          lines.append(g);
        }
        prior.delete(t.id);
        const moving=!stale && t.state==='running';
        g.classList.toggle('moving',moving);
        g.classList.toggle('still',!moving);
        let runner=g.querySelector('.runner');
        if (moving && !runner) {
          runner=g.firstElementChild.cloneNode(false);
          runner.setAttribute('class','runner');
          const phase=[...t.id].reduce((sum,ch)=>(sum*31+ch.charCodeAt(0))%2100,0);
          runner.style.animationDelay=-phase+'ms';
          g.append(runner);
        } else if (!moving) runner?.remove();
        for (const p of g.children) if (p.getAttribute('d')!==path) p.setAttribute('d',path);
        return {...t,el:g};
      });
      for (const old of prior.values()) old.remove();
    }
    const allowMotion = !stale && !root.closest('.quiet') && !matchMedia('(prefers-reduced-motion: reduce)').matches && !document.hidden;
    if (allowMotion && previous && previousFilter===filter) {
      const seen=new Set();
      for (const d of ds) {
        const was=previous.get(d.id);
        const returned=was==='running' && d.state==='done';
        const outbound=d.state==='running' && (!was || was==='queued');
        if (!returned && !outbound) continue;
        const key=JSON.stringify([nodeKey('lead',sender(d)),nodeKey('lane',d.lane),nodeKey('dest',d.dest.key)]);
        if (seen.has(key)) continue;
        seen.add(key);
        const link=links.find(t=>t.id===key);
        if (!link) continue;
        const pulse=link.el.firstElementChild.cloneNode(false);
        link.el.querySelector('.transfer')?.remove();
        pulse.setAttribute('class','transfer '+(returned?'returning':'outbound'));
        pulse.addEventListener('animationend',()=>pulse.remove(),{once:true});
        pulse.addEventListener('animationcancel',()=>pulse.remove(),{once:true});
        link.el.append(pulse);
        const endpoint=items.get(returned ? link.left : link.right);
        if (endpoint) {
          endpoint.getAnimations().filter(a=>a.id==='arrive').forEach(a=>a.cancel());
          endpoint.animate([{boxShadow:'0 0 0 0 transparent'},{boxShadow:'0 0 0 3px color-mix(in srgb,var(--tone) 30%,transparent)'},{boxShadow:'0 0 0 6px transparent'}],
            {id:'arrive',duration:420,delay:490,easing:'ease-out'});
        }
      }
    }
    if (!allowMotion) {
      for (const p of lines.querySelectorAll('.transfer')) p.remove();
      for (const n of items.values()) n.getAnimations().filter(a=>a.id==='arrive').forEach(a=>a.cancel());
    }
    previous=stale?null:new Map(ds.map(d=>[d.id,d.state]));
    previousFilter=filter;
    selection = selected && items.has(selected) ? selected : '';
    if (pointer && !items.has(pointer)) pointer = '';
    emphasize();
    root.querySelector('#no-flow').hidden = locations.size > 0;
    root.querySelector('#no-links').hidden = !!ds.length || !locations.size;
    unlinked=left.filter(l=>l.unlinked).map(l=>nodeKey('lead',l.id));
    pending.hidden=!unlinked.length;
    pending.textContent='미연결 '+unlinked.length;
    pending.title='요청 세션을 확인할 다음 작업으로 이동';
    root.querySelector('#session-count').textContent = left.length-unlinked.length;
    root.querySelector('#target-count').textContent = dests.size;
    root.querySelector('#flow-count').classList.toggle('idle',!ds.some(d=>d.state==='running'));
    root.querySelector('#flow-count').textContent = stale ? '갱신 중단' : '실행 중 '+ds.filter(d=>d.state==='running').length;
  }
  return { render, pause:()=>{previous=null;pointer='';}, focus: key => items.get(key)?.focus({preventScroll:true}), stateName };
};
