// Run: node --test tests/trial_handoff.test.js
const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../rosboard/html/js/subt_experiment.js'), 'utf8');
async function setup(condition, failPrepare = false) {
  const calls = [], topics = new Map();
  const element = () => ({style: {}, appendChild() {}, addEventListener() {}});
  const window = {SUBT: {experiment: {enabled: true}, studyFlow: {enabled: true},
    whitelist: [], isReplay: condition !== 'D', isDraw: condition === 'W',
    getSelectedSegment: () => 'config_1'}};
  const services = [];
  const ROSLIB = {
    Ros: class {
      constructor() { this.idCounter=0; this.responses=new Map(); }
      on(event, cb) { if (event === 'connection') setTimeout(cb, 0); }
      once(id, cb) { this.responses.set(id, cb); }
      removeListener(id) { this.responses.delete(id); }
      callOnConnection(request) {
        assert.equal(request.timeout, 60, 'handoff must exceed rosbridge default timeout');
        services.push(request.service);
        const cb=this.responses.get(request.id); this.responses.delete(request.id);
        cb({result:true, values:{success: !(failPrepare && request.service.endsWith('/prepare')), message:'test failure'}});
      }
    },
    Topic: class { constructor(opts) { this.name = opts.name; topics.set(this.name, this); }
      subscribe(cb) { this.cb = cb; } publish() { calls.push(this.name); } },
    ServiceRequest: class { constructor(v) { Object.assign(this,v); } },
    Message: class { constructor(v) { Object.assign(this,v); } },
    Service: class { constructor(opts) { this.name = opts.name; }
      callService(req, cb) {
        services.push(this.name);
        if (this.name === '/rosapi/subscribers') return cb({subscribers: ['coordinator']});
        if (this.name === '/rosapi/publishers') return cb({publishers: ['sensor']});
        cb({success: !(failPrepare && this.name.endsWith('/prepare')), message: 'test failure'});
      }
    }
  };
  if (condition === 'W') window.SUBT.startDrawSegment = (name, opts) => {
    calls.push(['draw', name, opts]); return Promise.resolve({ok:true});
  };
  const context = {window, ROSLIB, document: {readyState: 'complete', body: element(),
    createElement: element, getElementById: () => null},
    location: {search: '', protocol: 'http:', port: '8888', hostname: 'localhost'},
    URLSearchParams, console, setTimeout, clearTimeout,
    setInterval: cb => setInterval(cb, 5), clearInterval,
    fetch: (url, opts) => { calls.push([url, JSON.parse(opts.body)]); return Promise.resolve({json: () => Promise.resolve({ok:true})}); }};
  vm.runInNewContext(source, context);
  const ctrl = window.SUBT.experimentController;
  for (let i=0; i<100 && !ctrl.isReady(); i++) await new Promise(r => setTimeout(r,5));
  assert.equal(ctrl.isReady(), true);
  topics.get('/clock').cb({clock:{sec:10}});
  return {ctrl, calls, services, clock: topics.get('/clock')};
}
for (const condition of ['D','R','W']) test(`${condition}: preparation holds until explicit release`, async () => {
  const h = await setup(condition);
  await new Promise((resolve,reject) => h.ctrl.startTrial({condition, deferStart:true, noOverlay:true, onError:reject}, resolve));
  assert.equal(h.services.includes('/experiment/resume'), false);
  assert.equal(h.calls.some(c => Array.isArray(c) && c[0] === '/segments/resume'), false);
  assert.equal(h.ctrl.trialElapsedSimSec(), 0);
  if (condition === 'D') assert.ok(h.services.includes('/experiment/prepare'));
  else {
    const open = h.calls.find(c => Array.isArray(c) && (c[0] === '/segments/play' || c[0] === 'draw'));
    assert.equal((condition === 'W' ? open[2] : open[1]).paused, true);
    assert.ok(h.calls.some(c => c[0] === '/segments/seek'));
  }
  await h.ctrl.resumeTrial();
  if (condition === 'D') assert.ok(h.services.includes('/experiment/resume'));
  else assert.ok(h.calls.some(c => c[0] === '/segments/resume'));
  h.clock.cb({clock:{sec:12}});
  assert.equal(h.ctrl.trialElapsedSimSec(), 2);
  await assert.rejects(h.ctrl.resumeTrial(), /not prepared/);
  h.ctrl.stopTrial();
});
test('failed preparation cannot release a trial', async () => {
  const h = await setup('D', true);
  const error = await new Promise(resolve => h.ctrl.startTrial({condition:'D', deferStart:true, onError:resolve}, () => assert.fail('must not report ready')));
  assert.match(error.message, /test failure/);
  assert.equal(h.services.includes('/experiment/resume'), false);
  await assert.rejects(h.ctrl.resumeTrial(), /not prepared/);
});
test('whack-a-mole gates preparation and releases only after the reveal paints, including debug', async () => {
  const flow = fs.readFileSync(path.join(__dirname, '../rosboard/html/js/subt_study_flow.js'), 'utf8');
  const text = flow.slice(flow.indexOf('  function runTrialSet('), flow.indexOf('  function trialCountForSet('));
  const events = []; let ready, gameDone, options, finishTrial;
  const window = {SUBT: {experimentController: {currentTrial: () => 0, showOverlay: () => assert.fail('unexpected failure')},
    showMinigame: (done, opts) => {gameDone=done; options=opts;}}};
  const context = {window, Promise, cumulativeWhackamoleScore:0, hideShell(){},showTrialProgress(){},hideTrialProgress(){},
    debugMode: () => true, trialWhackamoleOptions: () => ({}), collectData(){},
    requestAnimationFrame: cb => {events.push('paint'); queueMicrotask(cb);},
    runRobotTrial: (condition,label,prepared) => new Promise(resolve => {
      finishTrial=resolve;
      ready=() => prepared(() => {events.push('release'); finishTrial(); return Promise.resolve();});
    })};
  vm.runInNewContext(text, context);
  const done = context.runTrialSet('R',1);
  await new Promise(r => setImmediate(r));
  assert.ok(options.waitFor, 'debug must not bypass the readiness gate');
  assert.deepEqual(events,[]);
  ready(); await options.waitFor;
  assert.deepEqual(events,[], 'preparing the trial must not release it');
  gameDone({}); await done;
  assert.deepEqual(events,['paint','paint','release']);
});
test('paused camera readiness uses a finite cached JPEG when MJPEG never decoded', async () => {
  const layout = fs.readFileSync(path.join(__dirname, '../rosboard/html/js/subt_layout.js'),'utf8');
  const text=layout.slice(layout.indexOf('  window.SUBT.waitForCameraReady ='),layout.indexOf('  function closeImg(img)'));
  const old={naturalWidth:0};const events=[];
  const context={window:{SUBT:{}},fixedCameraImg:old,Date,Promise,setTimeout,
    URL:{createObjectURL:()=>'blob:prepared-frame'},
    fetch:async url=>{assert.match(url,/camera\/preview.jpg/);return {ok:true,blob:async()=>({})};},
    makeImg:url=>{assert.equal(url,'blob:prepared-frame');const image={naturalWidth:0};queueMicrotask(()=>{image.naturalWidth=640;image.onload();});return image;},
    positionFixedCameraImg:()=>events.push('show-preview'),closeImg:image=>{assert.equal(image,old);events.push('close-broken-stream');},
    recycleCameraImg:()=>events.push('open-live-stream')};
  vm.runInNewContext(text,context);
  await context.window.SUBT.waitForCameraReady();
  assert.equal(context.fixedCameraImg.naturalWidth,640);
  assert.deepEqual(events,['show-preview','close-broken-stream']);
  context.window.SUBT.releaseCameraPreview();
  assert.equal(events.at(-1),'open-live-stream');
});
test('driving practice prepares under whack-a-mole and releases after reveal', async () => {
  const flow=fs.readFileSync(path.join(__dirname,'../rosboard/html/js/subt_study_flow.js'),'utf8');
  const text=flow.slice(flow.indexOf('  function runRobotPractice('),flow.indexOf('  function runConditionTraining('));
  const events=[];let robotReady,gameDone,options,endPractice;
  const ready=new Promise(resolve=>{robotReady=resolve;});
  const window={SUBT:{experimentController:{
    prepareCondition(){},startTrial(opts,done){assert.equal(opts.deferStart,true);assert.equal(opts.noOverlay,true);assert.equal(opts.isPractice,true);events.push('prepared');done();return true;},
    resumeTrial(){events.push('release');return Promise.resolve();},
    stopTrial(done){events.push('stop');done();},showOverlay(){assert.fail('unexpected preparation failure');}},
    showMinigame(done,opts){events.push('game');gameDone=done;options=opts;}}};
  const context={window,Promise,document:{createElement:()=>({style:{},addEventListener(){},remove(){}}),body:{appendChild(){}}},hideShell(){},hideExperimentOverlay(){},setViewerActive(){},
    waitForRobotReady:opts=>{assert.equal(opts.silent,true);return ready;},activateViewer:()=>Promise.resolve(),
    trialWhackamoleOptions:()=>({}),requestAnimationFrame:cb=>{events.push('paint');queueMicrotask(cb);},
    waitForTrialButton:()=>new Promise(resolve=>{endPractice=resolve;})};
  vm.runInNewContext(text,context);
  const finished=context.runRobotPractice({condition:'D'},[]);
  assert.deepEqual(events,['game'],'game starts without waiting for readiness');
  robotReady();await options.waitFor;
  assert.deepEqual(events,['game','prepared'],'prepared practice remains paused');
  gameDone();await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(events,['game','prepared','paint','paint','release']);
  endPractice();await finished;assert.equal(events.at(-1),'stop');
});

test('practice reset is rejected outside practice and prepares before resuming', async () => {
  const h=await setup('D');
  await assert.rejects(h.ctrl.resetPractice(),/only during driving practice/);
  await new Promise((resolve,reject)=>h.ctrl.startTrial({condition:'D',isPractice:true,deferStart:true,onError:reject},resolve));
  await h.ctrl.resumeTrial();
  const before=h.services.length;
  await h.ctrl.resetPractice();
  assert.deepEqual(h.services.slice(before),['/experiment/reset_practice','/experiment/resume']);
  assert.equal(h.ctrl.trialIsPractice(),true);
  assert.equal(h.ctrl.currentTrial(),0);
  h.ctrl.stopTrial();
});
test('first joystick practice skips whack-a-mole', async () => {
  const flow=fs.readFileSync(path.join(__dirname,'../rosboard/html/js/subt_study_flow.js'),'utf8');
  const text=flow.slice(flow.indexOf('  function runRobotPractice('),flow.indexOf('  function runConditionTraining('));
  let released=false;
  const window={SUBT:{experimentController:{prepareCondition(){},showOverlay(){},
    startTrial(opts,done){assert.equal(opts.noOverlay,false);done();return true;},
    resumeTrial(){released=true;return Promise.resolve();},stopTrial(done){done();}},
    showMinigame(){assert.fail('No minigame before first driving practice');}}};
  const context={window,Promise,document:{createElement:()=>({style:{},addEventListener(){},remove(){}}),body:{appendChild(){}}},
    hideShell(){},hideExperimentOverlay(){},setViewerActive(){},activateViewer:()=>Promise.resolve(),
    waitForRobotReady:()=>Promise.resolve(),requestAnimationFrame:cb=>queueMicrotask(cb),
    waitForTrialButton:()=>Promise.resolve()};
  vm.runInNewContext(text,context);
  await context.runRobotPractice({condition:'D',minigameBefore:false},[]);
  assert.equal(released,true);
  for (const name of ['operator_readiness_pilot', 'operator_readiness_3_cond_pilot']) {
    const config=JSON.parse(fs.readFileSync(path.join(__dirname,'../rosboard/html/study_flows',name+'.json'),'utf8'));
    assert.equal(config.conditionTraining.D[0].minigameBefore,false,name);
  }
});
test('scenario practice ends on an outcome and repeats from whack-a-mole without advancing', async () => {
 const flow=fs.readFileSync(path.join(__dirname,'../rosboard/html/js/subt_study_flow.js'),'utf8');
 const text=flow.slice(flow.indexOf('  function runRobotPractice('),flow.indexOf('  function runConditionTraining('));
 const events=[];let choices=0,outcomes=0;
 const window={SUBT:{experimentController:{prepareCondition(){},
  startTrial(opts,done){assert.equal(opts.isPractice,true);events.push('prepare');done();return true;},
  resumeTrial(){events.push('resume');return Promise.resolve();},
  holdPractice(){events.push('hold');return Promise.resolve();},
  repeatPractice(){events.push('repeat');},stopTrial(done){events.push('advance');done();},
  showOverlay(){assert.fail('unexpected error');}},
  showMinigame(done,opts){events.push('whackamole');opts.waitFor.then(done);}}};
 const context={window,Promise,Date,hideShell(){},hideExperimentOverlay(){},setViewerActive(){},
  waitForRobotReady:()=>Promise.resolve(),activateViewer:()=>Promise.resolve(),trialWhackamoleOptions:()=>({}),
  requestAnimationFrame:cb=>queueMicrotask(cb),
  waitForDriveOutcome:()=>Promise.resolve({outcome:outcomes++===0?'goal_reached':'timed_out'}),
  showDriveOutcome:result=>{events.push(result.outcome);return Promise.resolve();},
  choosePracticeRepeat:()=>Promise.resolve(choices++===0),
  document:{createElement(){assert.fail('Scenario practice must not create reset/end buttons');}},
  waitForTrialButton(){assert.fail('Scenario practice must end on goal or timeout');}};
 vm.runInNewContext(text,context);
 await context.runRobotPractice({condition:'D',endOnOutcome:true},[]);
 assert.equal(events.filter(e=>e==='whackamole').length,2);
 assert.equal(events.filter(e=>e==='advance').length,1);
 assert.ok(events.indexOf('repeat')<events.lastIndexOf('whackamole'));
 assert.ok(events.includes('goal_reached')&&events.includes('timed_out'));
 for(const name of ['operator_readiness_pilot','operator_readiness_3_cond_pilot']){
  const config=JSON.parse(fs.readFileSync(path.join(__dirname,'../rosboard/html/study_flows',name+'.json'),'utf8'));
  assert.equal(config.conditionTraining.D.find(p=>p.title==='Scenario Practice').endOnOutcome,true);
 }
});
test('replay practice covers silent preparation and resumes only after minigame reveal', async () => {
 const flow=fs.readFileSync(path.join(__dirname,'../rosboard/html/js/subt_study_flow.js'),'utf8');
 const text=flow.slice(flow.indexOf('  function runVideoPractice('),flow.indexOf('  function choosePracticeRepeat('));
 let readyRobot,gameDone,options;const events=[];
 const readiness=new Promise(resolve=>{readyRobot=resolve;});
 const context={Promise,window:{SUBT:{getSelectedSegment:()=> 'config_1',
  experimentController:{showOverlay(){assert.fail('no preparation overlay');}},
  showMinigame(done,opts){events.push('game');gameDone=done;options=opts;},
  waitForCameraReady:()=>Promise.resolve(),releaseCameraPreview(){}}},
  hideShell(){},hideExperimentOverlay(){},activateViewer:()=>Promise.resolve(),setViewerActive(){},
  waitForRobotReady:opts=>{assert.equal(opts.silent,true);return readiness;},
  trialWhackamoleOptions:()=>({}),requestAnimationFrame:cb=>{events.push('paint');queueMicrotask(cb);},
  waitForTrialButton:()=>Promise.resolve(),
  fetch:async(url,opts)=>{const body=JSON.parse(opts.body);if(url.endsWith('/play'))assert.equal(body.paused,true);events.push(url);return {json:async()=>({ok:true})};}};
 vm.runInNewContext(text,context);
 const finished=context.runVideoPractice({condition:'R'});
 assert.deepEqual(events,['game']);readyRobot();await options.waitFor;
 assert.equal(events.includes('/segments/resume'),false);
 gameDone();await finished;
 assert.ok(events.indexOf('/segments/resume')>events.lastIndexOf('paint'));
});
test('ending joystick practice waits for the stop acknowledgment before advancing',async()=>{
 const h=await setup('D');
 await new Promise((resolve,reject)=>h.ctrl.startTrial({condition:'D',isPractice:true,deferStart:true,onError:reject},resolve));
 await h.ctrl.resumeTrial();let advanced=false;
 h.ctrl.stopTrial(()=>{advanced=true;});
 assert.equal(advanced,false);
 assert.ok(h.services.includes('/experiment/stop'));
 await new Promise(resolve=>setImmediate(resolve));assert.equal(advanced,true);
});
