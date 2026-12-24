/* Activity is rendered from Relay's observations. No request bodies or additional provider calls. */
window.createChannelView = ({root, esc, mark, showTarget, formatTime, origins, linkDisplay}) => {
  const labels = {running:'실행 중',queued:'대기 중',done:'완료',failed:'실패',unknown:'결과 미확인',
    lost:'연결 끊김',denied:'권한 거절',truncated:'응답 잘림',quota_stopped:'한도 소진',busy:'모델 혼잡',timeout:'시간 초과'};
  const kind = k => k === 'done' ? 'done' : ['running','queued'].includes(k) ? 'live' : 'issue';
  const clock = t => new Date(t).toTimeString().slice(0,8);
  const modelLabel = model => model.replace(/^gemini-([0-9.]+)-([a-z])/i,(_,v,l)=>'Gemini '+v+' '+l.toUpperCase());
  const place = row => row.channel === 'ais' ? 'AI Studio' : row.node === 'oldlap' ? '구노트북' : row.node || (row.channel === 'ds' ? '자동 선택' : '이 PC');
  const state = (row, stale) => stale && kind(row.state)==='live' ? 'unknown' : row.state;
  const META = {cos:['COS','웹 ChatGPT',12],ais:['AIS','Google AI Studio',24],ds:['딥시크','스웜과 단독 작업',12],api:['API','OpenAI API · 버텍스 · 닷',12]};
  const service = id => META[id][0];
  const count = (rows,key) => rows.filter(r=>r.state===key).length;
  const isChannel = id => id in META;
  let current='', model='', status='all', expanded='', signature='', snapshot=null;
  function chip(id,s,stale) {
    const rows = (s.channels || []).filter(r=>r.channel===id);
    const live = id==='ais' ? s.ais?.running ?? count(rows,'running') : count(rows,'running');
    const markRunning = !stale && live>0;
    const n = id==='ais' ? (s.ais?.models || []).reduce((n,m)=>n+m.sent_24h,0) : rows.length;
    const sum = stale ? '갱신 중단' : live ? `실행 중 ${live}건` : (id==='ais' ? `24시간 전송 ${n}건` : `최근 기록 ${n}건`);
    return `<button type="button" class="route-chip ${id}${markRunning ? ' live' : ''}" data-channel="${id}" title="${service(id)} · ${sum}" aria-label="${service(id)} 작업 기록 열기"><i></i>${service(id)} <b>${stale ? '–' : live || n || '–'}</b></button>`;
  }
  function chart(rows,hours,now) {
    const hour = 3600000;
    const bins = Array.from({length:hours},()=>({live:0,done:0,issue:0}));
    for (const r of rows) {
      const bin = bins[hours - 1 - Math.floor(Math.max(0,now-r.started_at)/hour)];
      if (bin) bin[kind(r.state)]++;
    }
    const max = Math.max(1,...bins.map(b=>b.done+b.live+b.issue));
    return `<div class="ch-bars" aria-label="최근 ${hours}시간 요청 분포">${bins.map((b,i)=>{
      const start = clock(now - (hours-i)*hour).slice(0,5);
      const tip = `${start}부터 1시간 · 완료 ${b.done} · 진행 ${b.live} · 확인 필요 ${b.issue}`;
      return `<span title="${tip}">${['issue','live','done'].map(k=>`<i class="${k}" style="height:${b[k]*100/max}%"></i>`).join('')}</span>`;
    }).join('')}</div><div class="ch-axis"><span>${hours}시간 전</span><span>${hours/2}시간 전</span><span>지금</span></div>`;
  }
  function duration(r,now) {
    if (r.state==='running') return `<span data-since="${r.started_at}">${formatTime(now-r.started_at)}</span>`;
    if (!r.ended_at || r.ended_at<r.started_at) return '—';
    return formatTime(r.ended_at-r.started_at);
  }
  function paint(id,s,stale,now) {
    if (id!==current) { current=id; model=''; status='all'; expanded=''; signature=''; root.scrollTop=0; }
    snapshot={id,s,stale};
    const data=(s.channels || []).filter(r=>r.channel===id);
    const all=data.map(r=>({...r,state:state(r,stale)}));
    const groups=[...new Set(all.map(r=>r.model))];
    if (!groups.includes(model)) model='';
    const scope=all.filter(r=>!model || r.model===model);
    const visible=scope.filter(r=>status==='all' || kind(r.state)===status);
    const hours=META[id][2];
    const live=count(all,'running');
    const message=stale?'갱신 중단':live?'LIVE · '+service(id)+' '+live:'최근 기록 '+all.length;
    const counter=document.getElementById('flow-count');
    counter.textContent=message;counter.classList.toggle('idle',!live);
    const ids=new Set(data.map(r=>r.id));
    const dests=new Map(s.dispatches.filter(d=>ids.has(d.id)).map(d=>[d.id,d.dest.key]));
    const key=JSON.stringify([id,model,status,expanded,all,stale,[...dests],expanded && s.leads.map(l=>[l.id,l.title]),Math.floor(now/60000)]);
    if(signature===key) return;
    const priorChoice=root.querySelector('.ch-info select')?.value;
    const sameRow=root.querySelector('[data-row][aria-expanded=true]')?.dataset.row===expanded;
    const fresh=!signature, prev=root.querySelector('.ch-scroll')?.scrollTop || 0;
    const focused=root.contains(document.activeElement) ? document.activeElement.dataset.focus : null;
    const items=visible.map(r=>{
      const open=expanded===r.id, cls=kind(r.state), target=dests.get(r.id);
      const stamp=new Date(r.started_at);
      const day=(stamp.getMonth()+1)+'/'+stamp.getDate();
      return `<div class="ch-record ${cls}">
        <button class="ch-item" data-row="${esc(r.id)}" data-focus="row-${esc(r.id)}" aria-expanded="${open}">
          <time>${clock(r.started_at)}</time><span class="ch-model">${mark(id,15)}<strong>${esc(modelLabel(r.model))}</strong>${r.title ? `<em>${esc(r.title)}</em>` : ''}</span>
          <span class="ch-place">${esc(place(r))}</span><span class="ch-state">${esc(labels[r.state]||labels.unknown)}</span>
          <span class="ch-time">${duration(r,now)}</span><span class="ch-chevron">⌄</span>
        </button>
        ${open ? `<div class="ch-info"><div>${day} ${clock(r.started_at)} 시작${r.ended_at?' · '+clock(r.ended_at)+' 종료':''} · ${esc(place(r))}${r.note ? ' · '+esc(r.note) : ''}</div><div class="ch-origin">${esc(r.origin.unlinked ? r.origin.model : '요청 세션 · '+r.origin.title)}</div><code>${esc(r.id)}</code>${target ? `<button class="ch-jump" data-target-key="${esc(target)}">작업 흐름에서 보기 ↗</button>` : ''}</div>`:''}
      </div>`;
    }).join('');
    const modelRow = (m,n) => `<button type="button" data-model="${esc(m)}" data-focus="model-${esc(m)}" aria-pressed="${m===model}"><span>${esc(m?modelLabel(m):'전체 모델')}</span><b>${n}</b></button>`;
    const filters=[['all','전체'],['live','진행'],['done','완료'],['issue','확인 필요']];
    const label=META[id][1];
    root.dataset.channel=id;
    root.innerHTML=`<aside class="ch-side"><div class="ch-title">${mark(id,20)} <strong>${service(id)}</strong><span>${label}</span></div>
      <div class="ch-total"><b>${scope.length}</b><span>건 · 최근 ${hours}시간</span></div>
      ${chart(scope,hours,now)}
      <div class="ch-models">${modelRow('',all.length)}${groups.map(m=>modelRow(m,all.filter(r=>r.model===m).length)).join('')}</div>
      <div class="ch-foot">진행 중인 작업과 최근 종료 기록 최대 96건</div></aside>
      <section class="ch-main"><div class="ch-filters" role="group" aria-label="작업 상태">${filters.map(([k,v])=>`<button data-status="${k}" data-focus="filter-${k}" aria-pressed="${k===status}">${v} <b>${k==='all'?scope.length:scope.filter(r=>kind(r.state)===k).length}</b></button>`).join('')}</div>
      <div class="ch-columns"><span>시작 시각</span><span>모델</span><span class="ch-place">실행 위치</span><span>상태</span><span class="ch-time">경과</span><span></span></div>
      <div class="ch-scroll">${items || `<p class="ch-empty">${all.length?'이 조건에 맞는 기록이 없습니다.':'최근 '+hours+'시간 동안 확인된 '+service(id)+' 작업이 없습니다.'}</p>`}</div></section>`;
    const info=root.querySelector('.ch-info');
    if (info) origins.controls(info,visible.filter(r=>r.id===expanded),s.leads,linkDisplay);
    const select=info?.querySelector('select');
    if (select && sameRow && priorChoice && s.leads.some(l=>l.id===priorChoice)) {
      select.value=priorChoice;
      select.onchange();
    }
    if (!fresh) root.querySelector('.ch-scroll').scrollTop = prev;
    if (focused) [...root.querySelectorAll('[data-focus]')].find(n=>n.dataset.focus===focused)?.focus({preventScroll:true});
    signature=key;
  }
  root.addEventListener('click',e=>{
    const b=e.target.closest('button');
    if (!b || !snapshot) return;
    const d=b.dataset;
    if (d.targetKey) return showTarget(d.targetKey);
    if ('model' in d) {model=d.model; expanded='';}
    else if (d.status) {status=d.status;expanded='';}
    else if (d.row) expanded=expanded===d.row?'':d.row;
    else return;
    const {id,s,stale}=snapshot;
    paint(id,s,stale,Date.now());
    if (!d.row) root.querySelector('.ch-scroll').scrollTop=0;
    if (expanded) root.querySelector('.ch-info')?.scrollIntoView({block:'nearest'});
  });
  function attach(s,now) {
    const rows = s.channels || [];
    const current = new Set(s.dispatches.map(d=>d.id));
    const additions=rows.filter(r=>r.channel==='ais' && !current.has(r.id) && (r.state==='running' ||
      (r.state!=='unknown' && now-(r.ended_at || r.started_at)<1800000))).map(r=>({
        id:r.id,from_lead:r.source_id || null,from_hint:null,lane:'ais',
        dest:{key:'ais:'+r.model,label:modelLabel(r.model),lane:'ais',vendor:'google'},model:modelLabel(r.model),
        task:'AI Studio',state:r.state,started_at:r.started_at,ended_at:r.ended_at
      }));
    return additions.length ? {...s,dispatches:s.dispatches.concat(additions)} : s;
  }
  return {chip,paint,attach,isChannel};
};
