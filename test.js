process.env.WASLA_DATA='/tmp/wasla-test-'+Date.now()+'.json';
const assert=require('assert');const app=require('./api/app');const T=app._test;let n=0;
const ok=(c,m)=>{assert(c,m);n++;console.log('✓',m)};
async function call(method,path,body,token){let status,data;
 const req={method,url:path,headers:token?{authorization:'Bearer '+token}:{},
  async*[Symbol.asyncIterator](){if(body)yield Buffer.from(JSON.stringify(body))}};
 const res={writeHead(s){status=s},end(d){try{data=JSON.parse(d)}catch(e){data=d}}};
 await app(req,res);return{status,data}}
(async()=>{
 // auth: first Super Admin, second normal
 let a=await call('POST','/api/register',{name:'Kareem',email:'k@test',password:'secret1',company:'Birdie'});
 ok(a.data.user.role==='superadmin','first user Super Admin');
 let b=await call('POST','/api/register',{name:'Other',email:'o@test',password:'secret1',company:'OtherCo'});
 ok(b.data.user.role==='user','second user normal');
 let bad=await call('POST','/api/login',{email:'k@test',password:'wrong'});
 ok(bad.status===401,'wrong password rejected');
 const coA=a.data.company.id,coB=b.data.company.id;
 ok(a.data.company.channels.whatsapp.status==='not_connected','whatsapp starts not_connected (no fake connection)');
 // KB + conversation flow
 await call('POST','/api/kb',{companyId:coA,title:'أسعار داش كام',body:'سعر Dash Cam Ultra هو 1199 ريال مع خصم 200 ريال.',tags:['سعر']},a.data.token);
 let conv=await call('POST','/api/conversations',{companyId:coA,channel:'whatsapp',customerName:'عميل تجريبي',text:'ما سعر داش كام Ultra؟'},a.data.token);
 ok(conv.status===200&&conv.data.conversation.messages[0].from==='customer','manual conversation created with customer message');
 const convId=conv.data.conversation.id;
 // isolation: outsider cannot read/draft/update, nor add KB to company A
 let iso=await call('POST','/api/conversations/draft',{conversationId:convId},b.data.token);
 ok(iso.status===403,'tenant isolation: outsider draft denied');
 iso=await call('POST','/api/kb',{companyId:coA,title:'x',body:'y'},b.data.token);
 ok(iso.status===403,'tenant isolation: outsider KB denied');
 let bootB=await call('GET','/api/bootstrap',null,b.data.token);
 ok(bootB.data.conversations.length===0&&bootB.data.companies.length===1,'bootstrap only own company data');
 // KB answer with citation
 let d=await call('POST','/api/conversations/draft',{conversationId:convId},a.data.token);
 ok(d.data.draft.status==='pending_approval'&&d.data.draft.citation&&d.data.draft.citation.title==='أسعار داش كام','draft cites KB article, pending approval');
 ok(/1199/.test(d.data.draft.text),'draft text comes from KB body');
 const draftId=d.data.draft.id;
 // approval required: draft is not an agent/sandbox message until approved
 let before=await call('GET','/api/bootstrap',null,a.data.token);
 let msgs=before.data.conversations[0].messages;
 ok(!msgs.some(m=>m.sandbox),'nothing sent (even sandbox) before approval');
 let ap=await call('POST','/api/conversations/approve',{conversationId:convId,messageId:draftId},a.data.token);
 let approved=ap.data.conversation.messages.find(m=>m.id===draftId);
 ok(approved.from==='agent'&&approved.sandbox===true,'approved draft recorded sandbox-only in-app');
 let again=await call('POST','/api/conversations/approve',{conversationId:convId,messageId:draftId},a.data.token);
 ok(again.status===400,'double approval rejected');
 // honest escalation when KB has nothing
 let conv2=await call('POST','/api/conversations',{companyId:coA,channel:'email',customerName:'سائل',text:'ما سياسة استرجاع المنتج بعد سنة؟'},a.data.token);
 let d2=await call('POST','/api/conversations/draft',{conversationId:conv2.data.conversation.id},a.data.token);
 ok(d2.data.draft.escalated===true&&d2.data.draft.citation===null,'missing KB info -> honest escalation, no invented answer');
 // automation rule firing (tag + draft)
 await call('POST','/api/rules',{companyId:coA,keyword:'شكوى',action:'tag',value:'complaint'},a.data.token);
 let conv3=await call('POST','/api/conversations',{companyId:coA,channel:'messenger',customerName:'غاضب',text:'عندي شكوى من التأخير'},a.data.token);
 ok(conv3.data.rulesFired.length===1&&conv3.data.conversation.tags.includes('complaint'),'automation tag rule fired');
 await call('POST','/api/rules',{companyId:coA,keyword:'سعر',action:'draft',value:''},a.data.token);
 let msg=await call('POST','/api/conversations/message',{conversationId:convId,from:'customer',text:'وكم سعر التركيب؟'},a.data.token);
 ok(msg.data.rulesFired.length>=1&&msg.data.conversation.messages.some(m=>m.from==='draft'&&m.viaRule),'automation draft rule created pending draft');
 // assign + status
 let upd=await call('POST','/api/conversations/update',{conversationId:convId,status:'pending',assigneeId:a.data.user.id},a.data.token);
 ok(upd.data.conversation.status==='pending'&&upd.data.conversation.assigneeId===a.data.user.id,'assign + status update');
 // ticket SLA overdue (created 10h ago, urgent SLA 4h) vs fresh
 let old=await call('POST','/api/tickets',{companyId:coA,title:'قديمة',priority:'urgent',createdAt:Date.now()-10*3600e3},a.data.token);
 ok(old.data.ticket.overdue===true&&old.data.ticket.slaHours===4,'ticket SLA overdue flagged');
 let fresh=await call('POST','/api/tickets',{companyId:coA,title:'جديدة',priority:'normal'},a.data.token);
 ok(fresh.data.ticket.overdue===false&&fresh.data.ticket.dueAt>fresh.data.ticket.createdAt,'fresh ticket not overdue, due set');
 // contacts pipeline + analytics from actual data
 let ct=await call('POST','/api/contacts',{companyId:coA,name:'مهتم',contact:'0500000000',stage:'qualified'},a.data.token);
 ok(ct.data.contact.stage==='qualified','contact in pipeline stage');
 let an=await call('GET','/api/analytics?companyId='+coA,null,a.data.token);
 ok(an.data.analytics.conversations===3&&an.data.analytics.ticketsOverdue===1&&an.data.analytics.byStage.qualified===1,'analytics from actual conversations/tickets/contacts');
 ok(an.data.analytics.escalations>=1&&an.data.analytics.draftsApprovedSandbox>=1,'analytics counts escalations + sandbox sends');
 // channel settings: sandbox only, raw key never stored
 let ch=await call('POST','/api/channels',{companyId:coA,channel:'whatsapp',apiKey:'sk-test-1234abcd'},a.data.token);
 ok(ch.data.channels.whatsapp.status==='settings_saved_sandbox'&&ch.data.channels.whatsapp.keyHint==='••••abcd','channel sandbox settings, masked key hint only');
 ok(!JSON.stringify(T.getState()).includes('sk-test-1234abcd'),'raw API key never stored');
 // marketplace: clone approved built-in agent + workflow
 let boot=await call('GET','/api/bootstrap',null,a.data.token);
 ok(boot.data.marketplace.some(t=>t.builtin&&t.status==='approved'),'built-in approved templates listed');
 let clone=await call('POST','/api/marketplace/clone',{companyId:coA,templateId:'tpl-agent-support'},a.data.token);
 ok(clone.status===200&&clone.data.created.companyId===coA&&clone.data.created.sourceTemplateId==='tpl-agent-support','marketplace agent cloned into company');
 let cloneW=await call('POST','/api/marketplace/clone',{companyId:coA,templateId:'tpl-flow-complaint'},a.data.token);
 ok(cloneW.data.created.keyword==='شكوى'&&cloneW.data.created.action==='tag','marketplace workflow cloned as rule');
 // publish -> pending, not clonable, invisible to others; moderation by superadmin only
 let pub=await call('POST','/api/marketplace/publish',{kind:'agent',name:'وكيل كريم',description:'وصف',price:150,commissionPct:25,payload:{persona:'ودود'}},b.data.token);
 ok(pub.data.template.status==='pending'&&pub.data.template.price===150&&pub.data.template.commissionPct===25,'publish records price+commission, pending moderation');
 let tplId=pub.data.template.id;
 let early=await call('POST','/api/marketplace/clone',{companyId:coB,templateId:tplId},b.data.token);
 ok(early.status===404,'pending template cannot be cloned');
 let modByUser=await call('POST','/api/marketplace/moderate',{templateId:tplId,approve:true},b.data.token);
 ok(modByUser.status===403,'non-superadmin cannot moderate');
 let mod=await call('POST','/api/marketplace/moderate',{templateId:tplId,approve:true},a.data.token);
 ok(mod.data.template.status==='approved','superadmin approves template');
 let clone2=await call('POST','/api/marketplace/clone',{companyId:coB,templateId:tplId},b.data.token);
 ok(clone2.status===200&&/تجريبي/.test(clone2.data.note),'approved paid template clones, test-mode payment note');
 console.log('LOGIC OK',n,'checks');
})().catch(e=>{console.error(e);process.exit(1)});
