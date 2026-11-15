const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const path=require('node:path');
function game(opts) {
  let now=0,id=0,results=[];const timers=new Map(),elements=[];
  const element=()=>{const e={style:{},children:[],listeners:{},textContent:'',appendChild(c){this.children.push(c);},addEventListener(k,f){this.listeners[k]=f;},remove(){this.removed=true;}};elements.push(e);return e;};
  function schedule(f,delay){timers.set(++id,{at:now+delay,f});return id;}
  const window={SUBT:{}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../rosboard/html/js/subt_minigame.js'),'utf8'),{
    window,document:{createElement:element,body:element()},Math,Date:{now:()=>now},console,
    setTimeout:schedule,clearTimeout:i=>timers.delete(i),requestAnimationFrame:f=>schedule(f,16),
  });
  window.SUBT.showMinigame(r=>results.push(r),opts);
  return {results,elements,button:text=>elements.find(e=>e.textContent===text),advance(ms){
    const end=now+ms;
    while(true){let next=null;for(const [i,t] of timers)if(t.at<=end&&(!next||t.at<next[1].at))next=[i,t];if(!next)break;now=next[1].at;timers.delete(next[0]);next[1].f();}now=end;
  }};
}
const practice={durationMs:15000,practiceChoice:true,allowEarlyEnd:true,doneLabel:'Continue'};
test('practice pauses at 15 seconds and offers continuation',()=>{
 const g=game(practice);g.advance(14999);assert.equal(g.button('Keep Practicing').style.display,'none');
 g.advance(20);assert.equal(g.results.length,0);assert.equal(g.button('Keep Practicing').style.display,'inline-block');
 assert.ok(g.elements.some(e=>e.textContent.includes('does not count toward the total')));
 g.button('Continue').listeners.click();assert.equal(g.results.length,1);
});
test('optional second practice round forces continuation after 15 seconds',()=>{
 const g=game(practice);g.advance(15020);g.button('Keep Practicing').listeners.click();
 assert.equal(g.button('Keep Practicing').style.display,'none');g.advance(14999);assert.equal(g.results.length,0);
 g.advance(20);assert.equal(g.results.length,0);
 assert.ok(g.elements.some(e=>e.textContent==='Whack-a-mole practice is over. You will automatically continue now.'));
 g.advance(4000);assert.equal(g.results.length,0);
 g.advance(1000);assert.equal(g.results.length,1);g.button('Continue').listeners.click();assert.equal(g.results.length,1);
});
test('trial minigames retain automatic completion',()=>{
 const g=game({durationMs:1000});g.advance(1020);assert.equal(g.results.length,1);
});
