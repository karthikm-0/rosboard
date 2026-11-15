const {test}=require('node:test');const assert=require('node:assert/strict');const vm=require('node:vm');const fs=require('node:fs');const path=require('node:path');
test('topic announcements cannot create repeated subscriptions; reconnect restores them',()=>{
 const sent=[];
 class Socket{constructor(){this.OPEN=1;this.readyState=1;}send(s){sent.push(JSON.parse(s));}}
 const context={WebSocket:Socket,Map,JSON,console,location:{host:'localhost:8881'},window:{location:{protocol:'http:'}}};
 const source=fs.readFileSync(path.join(__dirname,'../rosboard/html/js/transports/WebSocketV1Transport.js'),'utf8');
 vm.runInNewContext(source+';globalThis.Transport=WebSocketV1Transport;',context);
 let transport;const subscribe=()=>transport.subscribe({topicName:'/state_estimation',maxUpdateRate:20});
 transport=new context.Transport({path:'/rosboard/v1',onOpen:subscribe,onTopics:subscribe});
 transport.connect();transport.ws.onopen();
 for(let i=0;i<100;i++)transport.ws.onmessage({data:JSON.stringify(['t',{}])});
 assert.equal(sent.length,1,'repeated announcements must not resubscribe');
 transport.ws.onopen();assert.equal(sent.length,2,'new connection must resubscribe');
 transport.unsubscribe({topicName:'/state_estimation'});subscribe();assert.equal(sent.length,4);
});
