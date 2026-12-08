// Run from repository root with Playwright available; Hugo preview on port 1319.
const {chromium}=require('playwright');
const fs=require('fs');
(async()=>{
 const label=process.argv[2]||'before';
 const b=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
 const p=await b.newPage({viewport:{width:1400,height:900}});
 await p.route('**/*',async r=>{
  if(new URL(r.request().url()).hostname!=='127.0.0.1')return r.abort();
  if(label==='before' && r.request().resourceType()==='document') {
   const response=await r.fetch();let html=await response.text();
   const old=require('node:child_process').execFileSync('git', ['show', '3a0bc4c4cbbdc37c96707400b8b6617933667c63:layouts/partials/timeline-rail.html'], {encoding:'utf8'});
   const style=old.match(/<style>[\s\S]*?<\/style>/)[0];
   const script=old.match(/<script>[\s\S]*?<\/script>/)[0];
   html=html.replace(/<style>\s*\/\*[\s\S]*?body\.home[\s\S]*?<\/style>/,style);
   html=html.replace(/<script>\s*\(function \(\) \{\s*var rail = document.getElementById\('tlRail'\)[\s\S]*?<\/script>/,script);
   return r.fulfill({response,body:html});
  }
  return r.continue();
 });
 const errors=[];p.on('pageerror',e=>errors.push(e.message));
 await p.goto('http://127.0.0.1:1319/',{waitUntil:'load'});await p.waitForTimeout(500);
 const c=await p.context().newCDPSession(p);await c.send('Performance.enable');
 await p.evaluate(()=>{
  window.audit={added:0,removed:0,renders:0,frames:[],long:[],wheels:[],samples:[]};
  new MutationObserver(ms=>{let changed=false;for(const m of ms){if(m.target.matches?.('.tl-list')){audit.added+=m.addedNodes.length;audit.removed+=m.removedNodes.length;changed=true;}}if(changed)audit.renders++;}).observe(document.querySelector('.tl-list'),{childList:true});
  new PerformanceObserver(l=>audit.long.push(...l.getEntries().map(e=>e.duration))).observe({type:'longtask'});
  document.addEventListener('wheel',e=>audit.wheels.push({cancelable:e.cancelable,prevented:e.defaultPrevented}),{passive:true});
  let last;function frame(t){if(last)audit.frames.push(t-last);last=t;requestAnimationFrame(frame)}requestAnimationFrame(frame);
  window.sample=()=>{let o={y:scrollY};for(const s of ['.masthead','.main','.tl-rail']){let r=document.querySelector(s).getBoundingClientRect();o[s]={x:r.x,y:r.y,h:r.height}}o.gap=getComputedStyle(document.querySelector('.tl-list')).gap;o.transform=getComputedStyle(document.querySelector('.tl-list')).transform;audit.samples.push(o);return o};sample();
 });
 const initial=await p.evaluate(()=>sample());
 await p.mouse.move(initial['.tl-rail'].x-12,initial['.tl-rail'].y+20);
 await p.mouse.wheel(0,120);await p.waitForTimeout(300);
 await p.evaluate(()=>{audit.added=0;audit.removed=0;audit.renders=0;audit.frames=[];audit.long=[]});
 const start=await c.send('Performance.getMetrics');
 await c.send('Tracing.start',{categories:'devtools.timeline',transferMode:'ReturnAsStream'});
 for(let i=0;i<100;i++){await p.mouse.wheel(0,120);await p.waitForTimeout(195)}
 const end=await c.send('Performance.getMetrics');
 const traceDone=new Promise(resolve=>c.once('Tracing.tracingComplete',resolve));await c.send('Tracing.end');const {stream}=await traceDone;let trace='';while(true){const x=await c.send('IO.read',{handle:stream});trace+=x.data;if(x.eof)break}await c.send('IO.close',{handle:stream});fs.writeFileSync(`.tmp-audit/${label}-trace.json`,trace);
 await p.evaluate(()=>sample());
 const scroll=[];for(const y of [20,100,300,600,10000]){await p.evaluate(y=>scrollTo(0,y),y);await p.waitForTimeout(120);scroll.push(await p.evaluate(()=>sample()))}
 const a=await p.evaluate(()=>audit);const metric={};for(const m of end.metrics){const old=start.metrics.find(x=>x.name===m.name);if(old)metric[m.name]=m.value-old.value}
 const events=JSON.parse(trace).traceEvents;const durations={};for(const n of ['Layout','UpdateLayoutTree','Paint','CompositeLayers','EventDispatch','WheelDispatch']){const es=events.filter(e=>e.ph==='X'&&(n==='WheelDispatch'?e.name==='EventDispatch'&&e.args?.data?.type==='wheel':e.name===n));durations[n]={count:es.length,ms:es.reduce((s,e)=>s+(e.dur||0)/1000,0)}}
 a.frames.sort((a,b)=>a-b);a.frameSummary={p50:a.frames[Math.floor(a.frames.length*.5)],p95:a.frames[Math.floor(a.frames.length*.95)],max:Math.max(...a.frames)};delete a.frames;
 fs.writeFileSync(`.tmp-audit/${label}-metrics.json`,JSON.stringify({label,initial,a,scroll,metric,durations,errors,resources:await p.evaluate(()=>performance.getEntriesByType('resource').map(x=>x.name))},null,2));
 console.log(JSON.stringify({label,added:a.added,removed:a.removed,renders:a.renders,frames:a.frameSummary,durations,samples:a.samples,errors}));await b.close();
})().catch(e=>{console.error(e);process.exit(1)});
