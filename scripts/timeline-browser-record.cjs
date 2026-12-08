// Run from repository root with Playwright available; Hugo preview on port 1319.
const {chromium}=require('playwright');const fs=require('fs');
(async()=>{
 const b=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
 for(const label of ['before','after']){
  const p=await b.newPage({viewport:{width:1400,height:900}});
  await p.route('**/*',async r=>{
   if(new URL(r.request().url()).hostname!=='127.0.0.1')return r.abort();
   if(label==='before'&&r.request().resourceType()==='document'){
    const response=await r.fetch();let html=await response.text();const old=require('node:child_process').execFileSync('git', ['show', '3a0bc4c4cbbdc37c96707400b8b6617933667c63:layouts/partials/timeline-rail.html'], {encoding:'utf8'});
    html=html.replace(/<style>\s*\/\*[\s\S]*?body\.home[\s\S]*?<\/style>/,old.match(/<style>[\s\S]*?<\/style>/)[0]);
    html=html.replace(/<script>\s*\(function \(\) \{\s*var rail = document.getElementById\('tlRail'\)[\s\S]*?<\/script>/,old.match(/<script>[\s\S]*?<\/script>/)[0]);return r.fulfill({response,body:html});
   }return r.continue();
  });
  await p.goto('http://127.0.0.1:1319/',{waitUntil:'load'});await p.waitForTimeout(400);
  const c=await p.context().newCDPSession(p);let frames=[];
  c.on('Page.screencastFrame',async e=>{frames.push({data:e.data,t:e.metadata.timestamp});await c.send('Page.screencastFrameAck',{sessionId:e.sessionId})});
  await c.send('Page.startScreencast',{format:'jpeg',quality:75,maxWidth:1000,maxHeight:643,everyNthFrame:2});
  let r=await p.locator('.tl-rail').boundingBox();await p.mouse.move(r.x-12,r.y+20);
  for(let i=0;i<10;i++){await p.mouse.wheel(0,i<7?120:-120);await p.waitForTimeout(230)}
  await p.mouse.move(1000,400);for(let i=0;i<8;i++){await p.mouse.wheel(0,80);await p.waitForTimeout(120)}
  await p.waitForTimeout(300);await c.send('Page.stopScreencast');fs.writeFileSync(`.tmp-audit/${label}-frames.json`,JSON.stringify(frames));await p.close();console.log(label,frames.length);
 }await b.close();
})().catch(e=>{console.error(e);process.exit(1)});
