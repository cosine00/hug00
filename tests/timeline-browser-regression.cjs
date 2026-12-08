// Browser integration checks; run explicitly with Hugo preview on port 1319.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('fs');
(async()=>{
 const b=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
 const p=await b.newPage({viewport:{width:1400,height:900}});let delayed=false,fail=false;const errors=[],checks=[];
 p.on('pageerror',e=>errors.push(e.message));
 await p.route('**/*',async r=>{
  const url=new URL(r.request().url());
  if(url.hostname!=='127.0.0.1')return r.abort();
  if(url.pathname.includes('/timeline/k/')&&delayed)await new Promise(r=>setTimeout(r,300));
  if(url.pathname.includes('/timeline/')&&fail)return r.fulfill({status:503,body:'offline'});
  return r.continue();
 });
 const wait=ms=>p.waitForTimeout(ms);
 const snap=()=>p.evaluate(()=>({y:scrollY,ids:[...document.querySelector('.tl-list').children].map(n=>n.dataset.tlKey),gap:getComputedStyle(document.querySelector('.tl-list')).gap,busy:document.querySelector('.tl-rail').hasAttribute('aria-busy'),count:document.querySelector('.tl-list').children.length}));
 const click=cls=>p.locator('.'+cls).evaluate(el=>el.click());
 const check=(name,value)=>{assert.ok(value,name);checks.push(name)};
 await p.goto('http://127.0.0.1:1319/',{waitUntil:'load'});await wait(300);
 check('initial 11 nodes',(await snap()).count===11);
 const rail=await p.locator('.tl-rail').boundingBox();let x=rail.x-12,y=rail.y+9;
 await p.mouse.move(x,y);await p.mouse.wheel(0,120);await wait(250);
 check('first wheel opens unfolded history',(await snap()).ids[0]==='all:0');
 await p.evaluate(()=>window.retained=document.querySelector('.tl-list').children[1]);
 await p.mouse.wheel(0,120);await wait(250);
 check('one step reuses overlapping DOM',await p.evaluate(()=>document.querySelector('.tl-list').firstElementChild===window.retained));
 check('timeline wheel holds page',(await snap()).y===0);
 await p.mouse.move(x,rail.y+45);await p.mouse.wheel(0,120);await wait(250);
 check('gap catches wheel',(await snap()).ids[0]==='all:2'&&(await snap()).y===0);
 await p.mouse.wheel(0,360);await wait(20);await p.mouse.wheel(0,-120);await wait(250);
 check('immediate direction reversal',(await snap()).ids[0]==='all:4');
 await p.evaluate(()=>{for(let i=0;i<3;i++)document.querySelector('.tl-more-down').click()});await wait(50);
 check('rapid down arrows advance five each',(await snap()).ids[0]==='all:19');
 await p.evaluate(()=>{for(let i=0;i<2;i++)document.querySelector('.tl-more-up').click()});await wait(50);
 check('rapid up arrows advance five each',(await snap()).ids[0]==='all:9');
 let stopped=await snap();await wait(400);check('no queued movement after stop',JSON.stringify(stopped.ids)===JSON.stringify((await snap()).ids));
 const synthetic=await p.evaluate(()=>{
  const z=document.querySelector('.tl-hotzone');const results=[];
  for(const options of [{ctrlKey:true,deltaY:120},{deltaX:200,deltaY:10},{deltaY:120,cancelable:false}]){
   let e=new WheelEvent('wheel',{bubbles:true,cancelable:true,...options});z.dispatchEvent(e);results.push(e.defaultPrevented);
  }return results;
 });check('zoom horizontal and noncancelable bypass',synthetic.every(x=>!x));
 let gap=(await snap()).gap;for(const y of [20,100,300,10000]){await p.evaluate(y=>scrollTo(0,y),y);await wait(80);check('page scroll fixed gap '+y,(await snap()).gap===gap)}
 await p.evaluate(()=>scrollTo(0,0));await wait(250);
 await p.mouse.move(1000,400);await p.mouse.wheel(0,120);await wait(200);check('body native scrolling',(await snap()).y>0);
 await p.evaluate(()=>scrollTo(0,0));await click('tl-more-reset');await wait(250);
 delayed=true;await click('tl-more-next');await click('tl-more-next');await click('tl-more-prev');await click('tl-more-reset');await wait(800);
 check('late requests cannot overwrite reset',(await snap()).ids.every(k=>k.startsWith('init:')));
 await click('tl-more-prev');await wait(800);check('left from initial selects RSS',(await snap()).ids[0]==='rss:0');
 await click('tl-more-reset');delayed=false;
 for(const kind of ['move','post','memo','music','movie','book','place','rss']){await click('tl-more-next');await wait(350);check('category '+kind,(await snap()).ids.every(k=>k.startsWith(kind+':')))}
 await click('tl-more-reset');await click('tl-more-prev');await wait(350);
 const rssCount=await p.locator('.tl-rail').getAttribute('data-kinds');
 const total=Number(rssCount.match(/rss:(\d+)/)[1]);
 for(let i=0;i<Math.ceil(total/5);i++){await click('tl-more-down');await wait(15)}
 await wait(350);
 check('oldest boundary stops at full final window',(await snap()).ids[0]==='rss:'+Math.max(0,total-11));
 check('oldest boundary releases page wheel',await p.evaluate(()=>{let e=new WheelEvent('wheel',{bubbles:true,cancelable:true,deltaY:120});document.querySelector('.tl-hotzone').dispatchEvent(e);return !e.defaultPrevented}));
 await click('tl-more-reset');await wait(250);
 check('latest boundary releases page wheel',await p.evaluate(()=>{let e=new WheelEvent('wheel',{bubbles:true,cancelable:true,deltaY:-120});document.querySelector('.tl-hotzone').dispatchEvent(e);return !e.defaultPrevented}));
 await p.locator('.tl-node').first().focus();await wait(200);
 check('keyboard focus opens glass popup',await p.locator('.tl-pop').first().evaluate(el=>getComputedStyle(el).visibility==='visible'));
 await p.evaluate(()=>scrollTo(0,20));await wait(30);
 check('page scrolling suppresses even focused popup',await p.locator('.tl-pop').first().evaluate(el=>getComputedStyle(el).visibility==='hidden'));
 await wait(300);check('keyboard popup restores after settle',await p.locator('.tl-pop').first().evaluate(el=>getComputedStyle(el).visibility==='visible'));
 await p.evaluate(()=>{document.activeElement.blur();scrollTo(0,0)});await wait(250);
 await p.mouse.move(x,rail.y+9);await p.mouse.wheel(0,120);await wait(250);
 for(let i=0;i<5;i++){await p.mouse.wheel(0,120);await wait(70)}
 check('continuous history scrolling suppresses popup',await p.locator('.tl-pop').first().evaluate(el=>getComputedStyle(el).visibility==='hidden'));
 await wait(350);
 check('stationary pointer restores current popup after scrolling',await p.evaluate(()=>{
  const item=document.querySelector('.tl-item:hover');
  return item && item.classList.contains('is-hover') && getComputedStyle(item.querySelector('.tl-pop')).visibility==='visible';
 }));
 await p.mouse.move(1000,400);const left=await snap();await wait(350);
 check('leaving hotzone clears queued motion',JSON.stringify((await snap()).ids)===JSON.stringify(left.ids));
 await p.emulateMedia({reducedMotion:'reduce'});await click('tl-more-reset');await click('tl-more-down');await wait(250);
 check('reduced motion has no column transform',await p.locator('.tl-list').evaluate(el=>getComputedStyle(el).transform==='none'));
 await p.emulateMedia({reducedMotion:'no-preference'});
 await click('tl-more-reset');await wait(250);
 await p.setViewportSize({width:1400,height:420});await wait(200);check('short viewport capacity',(await snap()).count<11&&(await snap()).count>=3);
 await p.setViewportSize({width:900,height:700});await wait(200);check('narrow hidden',await p.locator('.tl-rail').isHidden());
 await p.setViewportSize({width:1400,height:900});await wait(200);
 for(const theme of ['paper','night']){await p.evaluate(t=>document.documentElement.dataset.theme=t,theme);await p.screenshot({path:'.tmp-audit/timeline-'+theme+'.png'})}
 await p.reload({waitUntil:'load'});fail=true;await click('tl-more-next');await wait(500);
 check('load failure restores displayed state',(await snap()).ids[0]==='init:0'&&!(await snap()).busy);
 await click('tl-more-next');await wait(100);
 check('cooldown does not trap wheel',await p.evaluate(()=>{const e=new WheelEvent('wheel',{bubbles:true,cancelable:true,deltaY:120});document.querySelector('.tl-hotzone').dispatchEvent(e);return !e.defaultPrevented}));
 check('no JS errors',errors.length===0);
 fs.writeFileSync('.tmp-audit/regression.json',JSON.stringify({checks,errors},null,2));console.log(checks);await b.close();
})().catch(e=>{console.error(e);process.exit(1)});
