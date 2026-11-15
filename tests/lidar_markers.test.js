const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const path=require('node:path');
const {mat4}=require('../rosboard/html/js/gl-matrix.js');
const js=name=>fs.readFileSync(path.join(__dirname,'../rosboard/html/js',name),'utf8');
function scene(yaw) {
 const dots=[],labels=[];let canvas;
 const ctx={clearRect(){},beginPath(){},arc(x,y){this.point=[x,y];},fill(){dots.push({point:this.point,color:this.fillStyle});},stroke(){},strokeText(){},fillText(text){labels.push(text);}};
 class Viewer {
  onCreate(){this.gl={canvas:{width:500,height:500},ondraw(){}};this.cam_pos=[0,0,0];this.proj=mat4.create();this.view=mat4.create();this.mvp=mat4.create();this.wrapper2=[{appendChild(c){canvas=c;}}];}
  draw(){this.drawObjectsGl=[];}
 }
 const window={SUBT:{lidarTopdown:{enabled:true,lidarTopic:'/X1/points_preview',followYaw:true,height:30},robotPose:{x:0,y:0,z:0,yaw},lidarMarkers:{takeover:{x:1,y:0,z:0},goal:{x:0,y:1,z:0}}}};
 vm.runInNewContext(js('subt_topdown.js'),{window,Space3DViewer:Viewer,GL:{Mesh:{load:()=>({deleteBuffers(){}})}},mat4,DEG2RAD:Math.PI/180,document:{createElement:()=>({style:{},getContext:()=>ctx})},Math,Number});
 const view=new Viewer();view.topicName='/X1/points_preview';view.onCreate();view.gl.ondraw();
 return {view,window,dots,labels,canvas};
}
test('takeover and goal render red/cyan, with forward-up yaw tracking',()=>{
 const a=scene(0);assert.equal(a.dots.length,2);assert.equal(a.dots[0].color,'#ff5252');assert.equal(a.dots[1].color,'#00ffff');
 assert.ok(Math.abs(a.dots[0].point[0]-250)<.001);assert.ok(a.dots[0].point[1]<250);
 const b=scene(Math.PI/2);assert.ok(Math.abs(b.dots[1].point[0]-250)<.001);assert.ok(b.dots[1].point[1]<250);
 assert.deepEqual(a.labels,[]);
 a.dots.length=0;a.window.SUBT.hideLidarMarkers=true;a.view.gl.ondraw();assert.equal(a.dots.length,0);
 a.window.SUBT.hideLidarMarkers=false;
 a.dots.length=0;a.window.SUBT.lidarMarkers.goal={x:1000,y:1000,z:0};a.view.gl.ondraw();assert.equal(a.dots.length,1);
});
test('bag key points are captured without creating visible topic panels',()=>{
 const code=js('index.js');const block=code.slice(code.indexOf('let onMsg ='),code.indexOf('let currentTopics ='))+';globalThis.receive=onMsg;';
 const window={SUBT:{lidarTopdown:{goalTopic:'/key_points/goal',takeoverTopic:'/key_points/takeover'}}};
 const context={window,subscriptions:{},console};vm.runInNewContext(block,context);
 context.receive({_topic_name:'/key_points/goal',header:{frame_id:'map'},point:{x:2,y:3,z:0}});
 assert.equal(window.SUBT.lidarMarkers.goal.x,2);
 context.receive({_topic_name:'/key_points/goal',header:{frame_id:'camera'},point:{x:9,y:9}});
 assert.equal(window.SUBT.lidarMarkers.goal.x,2);
});
test('configured lidar follows yaw and includes both marker topics',()=>{
 const context={window:{}};vm.runInNewContext(js('subt_config.js'),{...context,URLSearchParams,location:{search:''},document:{createElement:()=>({}),head:{appendChild(){}}}});
 assert.equal(context.window.SUBT.lidarTopdown.followYaw,true);
 assert.equal(context.window.SUBT.lidarTopdown.goalTopic,'/key_points/goal');
});

test('successive lidar draws release old GPU buffers while preserving static meshes',()=>{
 const s=scene(0);let deleted=0;
 const mesh={deleteBuffers(){deleted++;}};
 s.view.gridMesh={deleteBuffers(){assert.fail('static grid must survive');}};
 s.view.axesMesh={deleteBuffers(){assert.fail('static axes must survive');}};
 s.view.drawObjectsGl=[{mesh},{mesh},{mesh:s.view.gridMesh},{mesh:s.view.axesMesh}];
 s.view.draw([]);assert.equal(deleted,1);
});
