// WASLA AI — omnichannel customer engagement / CRM (standalone rebuild).
// Node, zero dependencies. Runs locally via server.js and on Vercel as a serverless function.
// State is in-memory + data.json locally; for production persistence connect Vercel Blob / a database.
// HONEST LIMITS: official WhatsApp/Messenger/Instagram need the company's own provider
// accounts + API keys. Here channels are settings/sandbox only — NOTHING is ever sent
// externally. Conversations are created manually/imported by the user. The "AI" drafter
// is keyword matching over the company knowledge base only, with citation, and it
// escalates honestly when the KB has no answer. Drafts need human approval, and an
// approved "send" is recorded in-app only (sandbox). Payments are test-mode notes only.
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const DATA_FILE=process.env.WASLA_DATA||path.join(__dirname,'..','data.json');
const CHANNELS=['whatsapp','messenger','instagram','email'];
const STAGES=['new','contacted','qualified','proposal','won','lost'];
const SLA_HOURS={urgent:4,high:8,normal:24,low:72};
let S={users:[],companies:[],conversations:[],kb:[],agents:[],rules:[],tickets:[],contacts:[],templates:[],sessions:{},seq:1};
try{if(fs.existsSync(DATA_FILE))S=Object.assign(S,JSON.parse(fs.readFileSync(DATA_FILE,'utf8')))}catch(e){}
const save=()=>{try{fs.writeFileSync(DATA_FILE,JSON.stringify(S))}catch(e){}};
const id=()=>'id'+(S.seq++);
const now=()=>Date.now();
const hash=p=>{const s=crypto.randomBytes(8).toString('hex');return s+':'+crypto.scryptSync(p,s,32).toString('hex')};
const verify=(p,h)=>{const[s,x]=String(h).split(':');return !!x&&crypto.timingSafeEqual(Buffer.from(x,'hex'),crypto.scryptSync(p,s,32))};

// Built-in marketplace templates (labelled as built-in; cloned into a company, never auto-applied).
if(!S.templates.length){S.templates=[
 {id:'tpl-agent-support',kind:'agent',name:'وكيل دعم عام',description:'وكيل يصيغ ردودًا من قاعدة معرفة شركتك فقط مع الاستشهاد بالمصدر.',payload:{persona:'دعم ودود ومختصر، يجيب من قاعدة المعرفة فقط ويصعّد عند غياب المعلومة.'},price:0,commissionPct:0,status:'approved',publisherId:null,builtin:true,clones:0},
 {id:'tpl-agent-sales',kind:'agent',name:'وكيل مبيعات',description:'وكيل يعرّف بالمنتجات والأسعار الموجودة في قاعدة المعرفة فقط.',payload:{persona:'مبيعات استشارية، لا يخترع أسعارًا أو عروضًا غير موجودة في قاعدة المعرفة.'},price:199,commissionPct:20,status:'approved',publisherId:null,builtin:true,clones:0},
 {id:'tpl-flow-price',kind:'workflow',name:'سير عمل: استفسار عن السعر',description:'عند ذكر «سعر» يضيف وسم pricing ويجهّز مسودة رد من قاعدة المعرفة.',payload:{keyword:'سعر',action:'tag',value:'pricing'},price:0,commissionPct:0,status:'approved',publisherId:null,builtin:true,clones:0},
 {id:'tpl-flow-complaint',kind:'workflow',name:'سير عمل: شكوى',description:'عند ذكر «شكوى» يضيف وسم complaint لمتابعة عاجلة.',payload:{keyword:'شكوى',action:'tag',value:'complaint'},price:99,commissionPct:15,status:'approved',publisherId:null,builtin:true,clones:0},
];save()}

// ---------- KB keyword-matching drafter (honest: not an LLM) ----------
const STOP=new Set(['في','من','إلى','الى','على','عن','ما','ماذا','هل','هو','هي','أنا','انا','عايز','عاوز','لو','سمحت','the','a','an','is','are','to','of','for','please','i','you','my']);
const norm=s=>String(s||'').toLowerCase().replace(/[\u064B-\u0652]/g,'').replace(/[إأآ]/g,'ا').replace(/ة/g,'ه').replace(/ى/g,'ي').replace(/[^\p{L}\p{N}\s]/gu,' ');
const tokens=s=>[...new Set(norm(s).split(/\s+/).filter(w=>w.length>2&&!STOP.has(w)))];
function draftReply(companyId,question){
  const q=tokens(question);
  const arts=S.kb.filter(a=>a.companyId===companyId);
  let best=null;
  for(const a of arts){
    const titleT=new Set(tokens(a.title)),bodyT=new Set(tokens(a.body+' '+(a.tags||[]).join(' ')));
    let score=0;const hits=[];
    for(const w of q){if(titleT.has(w)){score+=2;hits.push(w)}else if(bodyT.has(w)){score+=1;hits.push(w)}}
    if(!best||score>best.score)best={article:a,score,hits};
  }
  // Require at least 2 points of real overlap; otherwise escalate honestly.
  if(!best||best.score<2)return{ok:false,escalated:true,score:best?best.score:0,
    text:'لا توجد معلومة كافية في قاعدة معرفة الشركة للإجابة عن هذا السؤال، لذا تم التصعيد لموظف بشري بدل اختراع رد.',
    citation:null,method:'مطابقة كلمات مفتاحية مع قاعدة المعرفة فقط (ليست نموذج لغوي) — لا نتيجة كافية'};
  return{ok:true,escalated:false,score:best.score,hits:best.hits,
    text:best.article.body,
    citation:{articleId:best.article.id,title:best.article.title},
    method:'مطابقة كلمات مفتاحية مع قاعدة المعرفة فقط (ليست نموذج لغوي) — الرد من المقال المستشهد به'};
}

// ---------- automation rules ----------
function applyRules(conv,text){
  const fired=[];
  for(const r of S.rules.filter(r=>r.companyId===conv.companyId&&r.enabled!==false)){
    if(!norm(text).includes(norm(r.keyword))||!norm(r.keyword))continue;
    if(r.action==='tag'&&r.value&&!conv.tags.includes(r.value))conv.tags.push(r.value);
    else if(r.action==='assign'&&r.value)conv.assigneeId=r.value;
    else if(r.action==='draft'){const d=draftReply(conv.companyId,text);
      conv.messages.push({id:id(),from:'draft',text:d.text,citation:d.citation,escalated:d.escalated,status:'pending_approval',at:now(),viaRule:r.id});}
    else continue;
    fired.push(r.id);
  }
  return fired;
}
const ticketView=t=>({...t,overdue:t.status!=='closed'&&now()>t.dueAt});
function analytics(companyId){
  const convs=S.conversations.filter(c=>c.companyId===companyId);
  const byChannel={},byStatus={open:0,pending:0,closed:0};
  let draftsPending=0,draftsApproved=0,escalations=0;
  for(const c of convs){byChannel[c.channel]=(byChannel[c.channel]||0)+1;if(byStatus[c.status]!=null)byStatus[c.status]++;
    for(const m of c.messages){if(m.from==='draft'&&m.status==='pending_approval')draftsPending++;
      if(m.sandbox)draftsApproved++;if(m.escalated)escalations++;}}
  const tix=S.tickets.filter(t=>t.companyId===companyId);
  const byStage={};for(const s of STAGES)byStage[s]=0;
  for(const c of S.contacts.filter(c=>c.companyId===companyId))if(byStage[c.stage]!=null)byStage[c.stage]++;
  return{conversations:convs.length,byChannel,byStatus,draftsPending,draftsApprovedSandbox:draftsApproved,escalations,
    tickets:tix.length,ticketsOpen:tix.filter(t=>t.status!=='closed').length,ticketsOverdue:tix.filter(t=>ticketView(t).overdue).length,
    contacts:S.contacts.filter(c=>c.companyId===companyId).length,byStage,
    kbArticles:S.kb.filter(a=>a.companyId===companyId).length,
    note:'أرقام محسوبة من محادثاتك وتذاكرك الفعلية داخل التطبيق فقط'};
}

// ---------- HTTP API ----------
function json(res,code,obj){res.writeHead(code,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(obj))}
const pubUser=u=>({id:u.id,name:u.name,email:u.email,role:u.role});
const memberOf=(co,userId)=>co&&co.members.find(m=>m.userId===userId);
const freshChannels=()=>Object.fromEntries(CHANNELS.map(c=>[c,{status:'not_connected',
  note:'غير متصل: يحتاج حساب مزوّد رسمي ومفاتيح API خاصة بالشركة. الإعدادات هنا sandbox فقط ولا يُرسل أي شيء خارجيًا.'}]));
async function handler(req,res){
  const url=new URL(req.url,'http://x');const p=url.pathname;
  let body='';for await(const c of req)body+=c;let b={};try{b=body?JSON.parse(body):{}}catch(e){return json(res,400,{error:'JSON غير صالح'})}
  const token=(req.headers.authorization||'').replace('Bearer ','');const me=S.users.find(u=>u.id===S.sessions[token]);
  const need=()=>{if(!me){json(res,401,{error:'سجّل الدخول أولًا'});return false}return true};
  // company guard: returns company or null after sending 403
  const coGuard=cid=>{const co=S.companies.find(c=>c.id===cid);
    if(!co||!memberOf(co,me.id)){json(res,403,{error:'غير مصرح: لست عضوًا في هذه الشركة'});return null}return co};
  try{
  if(p==='/api/register'&&req.method==='POST'){if(!b.email||!b.password)return json(res,400,{error:'الإيميل وكلمة المرور مطلوبان'});
    if(S.users.some(u=>u.email===b.email))return json(res,409,{error:'الإيميل مسجل'});
    const u={id:id(),name:b.name||'مستخدم',email:b.email,pass:hash(b.password),role:S.users.length===0?'superadmin':'user'};S.users.push(u);
    const co={id:id(),name:b.company||'شركتي',ownerId:u.id,members:[{userId:u.id,role:'owner'}],channels:freshChannels()};S.companies.push(co);
    const t=crypto.randomBytes(16).toString('hex');S.sessions[t]=u.id;save();return json(res,200,{token:t,user:pubUser(u),company:co})}
  if(p==='/api/login'&&req.method==='POST'){const u=S.users.find(x=>x.email===b.email);
    if(!u||!verify(b.password||'',u.pass))return json(res,401,{error:'بيانات دخول غير صحيحة'});
    const t=crypto.randomBytes(16).toString('hex');S.sessions[t]=u.id;save();return json(res,200,{token:t,user:pubUser(u)})}
  if(!need())return;
  if(p==='/api/bootstrap'){const cos=S.companies.filter(c=>memberOf(c,me.id));const ids=new Set(cos.map(c=>c.id));
    const mine=x=>ids.has(x.companyId);
    return json(res,200,{user:pubUser(me),companies:cos,channels:CHANNELS,stages:STAGES,
      conversations:S.conversations.filter(mine),kb:S.kb.filter(mine),agents:S.agents.filter(mine),
      rules:S.rules.filter(mine),tickets:S.tickets.filter(mine).map(ticketView),contacts:S.contacts.filter(mine),
      marketplace:S.templates.filter(t=>t.status==='approved'||t.publisherId===me.id||me.role==='superadmin'),
      members:S.users.filter(u=>cos.some(c=>memberOf(c,u.id))).map(pubUser)})}
  if(p==='/api/companies'&&req.method==='POST'){const co={id:id(),name:b.name||'شركة جديدة',ownerId:me.id,
    members:[{userId:me.id,role:'owner'}],channels:freshChannels()};S.companies.push(co);save();return json(res,200,{company:co})}
  if(p==='/api/companies/invite'&&req.method==='POST'){const co=coGuard(b.companyId);if(!co)return;
    const u=S.users.find(x=>x.email===b.email);if(!u)return json(res,404,{error:'لا يوجد مستخدم بهذا الإيميل'});
    if(!memberOf(co,u.id))co.members.push({userId:u.id,role:b.role||'agent'});save();return json(res,200,{company:co})}
  // Channel adapter settings: sandbox only, raw keys are NEVER stored (masked hint only).
  if(p==='/api/channels'&&req.method==='POST'){const co=coGuard(b.companyId);if(!co)return;
    if(!CHANNELS.includes(b.channel))return json(res,400,{error:'قناة غير معروفة'});
    co.channels[b.channel]={status:'settings_saved_sandbox',
      keyHint:b.apiKey?('••••'+String(b.apiKey).slice(-4)):null,
      note:'إعدادات محفوظة في وضع sandbox فقط. الاتصال الرسمي يحتاج حساب مزوّد ومفاتيح API والتحقق منه خارج هذا التصدير؛ لا تُرسل رسائل خارجية من هنا.'};
    save();return json(res,200,{channels:co.channels})}
  // Unified inbox — conversations are created manually/imported here (no fake inbound).
  if(p==='/api/conversations'&&req.method==='POST'){const co=coGuard(b.companyId);if(!co)return;
    if(!CHANNELS.includes(b.channel))return json(res,400,{error:'قناة غير معروفة'});
    const conv={id:id(),companyId:co.id,channel:b.channel,customerName:b.customerName||'عميل',
      customerContact:b.customerContact||'',status:'open',assigneeId:b.assigneeId||null,tags:[],
      messages:[],createdAt:now(),updatedAt:now()};
    if(b.text)conv.messages.push({id:id(),from:'customer',text:String(b.text),at:now()});
    S.conversations.push(conv);
    const fired=b.text?applyRules(conv,b.text):[];
    save();return json(res,200,{conversation:conv,rulesFired:fired,
      note:'محادثة أُنشئت يدويًا/بالاستيراد داخل التطبيق — ليست رسالة واردة من قناة رسمية'})}
  const convOf=()=>S.conversations.find(c=>c.id===b.conversationId);
  if(p==='/api/conversations/message'&&req.method==='POST'){const conv=convOf();if(!conv||!coGuard(conv.companyId))return;
    if(!b.text)return json(res,400,{error:'نص الرسالة مطلوب'});
    const from=b.from==='agent'?'agent':'customer';
    conv.messages.push({id:id(),from,text:String(b.text),at:now(),...(from==='agent'?{sandbox:true,note:'مسجل داخل التطبيق فقط (sandbox) — لم يُرسل لقناة خارجية'}:{})});
    conv.updatedAt=now();
    const fired=from==='customer'?applyRules(conv,b.text):[];
    save();return json(res,200,{conversation:conv,rulesFired:fired})}
  if(p==='/api/conversations/update'&&req.method==='POST'){const conv=convOf();if(!conv||!coGuard(conv.companyId))return;
    if(b.status&&!['open','pending','closed'].includes(b.status))return json(res,400,{error:'حالة غير معروفة'});
    if(b.status)conv.status=b.status;
    if('assigneeId' in b)conv.assigneeId=b.assigneeId||null;
    if(Array.isArray(b.tags))conv.tags=b.tags.map(String);
    conv.updatedAt=now();save();return json(res,200,{conversation:conv})}
  // AI-agent drafter: KB only, citation or honest escalation; draft needs approval.
  if(p==='/api/conversations/draft'&&req.method==='POST'){const conv=convOf();if(!conv||!coGuard(conv.companyId))return;
    const last=[...conv.messages].reverse().find(m=>m.from==='customer');
    const q=b.question||(last&&last.text)||'';
    if(!q)return json(res,400,{error:'لا يوجد سؤال عميل لصياغة رد عليه'});
    const d=draftReply(conv.companyId,q);
    const msg={id:id(),from:'draft',text:d.text,citation:d.citation,escalated:d.escalated,
      status:'pending_approval',method:d.method,at:now()};
    conv.messages.push(msg);conv.updatedAt=now();save();
    return json(res,200,{draft:msg,conversation:conv,note:'مسودة بانتظار اعتماد بشري — لم تُرسل لأي قناة'})}
  if(p==='/api/conversations/approve'&&req.method==='POST'){const conv=convOf();if(!conv||!coGuard(conv.companyId))return;
    const m=conv.messages.find(x=>x.id===b.messageId);
    if(!m||m.from!=='draft'||m.status!=='pending_approval')return json(res,400,{error:'لا توجد مسودة بانتظار الاعتماد بهذا المعرف'});
    if(b.reject){m.status='rejected';save();return json(res,200,{conversation:conv,note:'رُفضت المسودة ولم تُرسل'})}
    if(b.editedText)m.text=String(b.editedText);
    m.from='agent';m.status='approved';m.sandbox=true;
    m.note='إرسال sandbox مسجل داخل التطبيق فقط — الاتصال الرسمي بالقناة يحتاج حساب مزوّد ومفاتيح API';
    conv.updatedAt=now();save();return json(res,200,{conversation:conv,note:m.note})}
  if(p==='/api/kb'&&req.method==='POST'){const co=coGuard(b.companyId);if(!co)return;
    if(!b.title||!b.body)return json(res,400,{error:'عنوان المقال ونصه مطلوبان'});
    const a={id:id(),companyId:co.id,title:String(b.title),body:String(b.body),
      tags:Array.isArray(b.tags)?b.tags.map(String):[]};
    S.kb.push(a);save();return json(res,200,{article:a})}
  if(p==='/api/kb/delete'&&req.method==='POST'){const a=S.kb.find(x=>x.id===b.articleId);
    if(!a||!coGuard(a.companyId))return;S.kb=S.kb.filter(x=>x.id!==a.id);save();return json(res,200,{ok:true})}
  if(p==='/api/agents'&&req.method==='POST'){const co=coGuard(b.companyId);if(!co)return;
    const ag={id:id(),companyId:co.id,name:b.name||'وكيل',persona:b.persona||'',sourceTemplateId:null};
    S.agents.push(ag);save();return json(res,200,{agent:ag})}
  if(p==='/api/rules'&&req.method==='POST'){const co=coGuard(b.companyId);if(!co)return;
    if(!b.keyword||!['tag','assign','draft'].includes(b.action))return json(res,400,{error:'كلمة مفتاحية وإجراء (tag/assign/draft) مطلوبان'});
    const r={id:id(),companyId:co.id,keyword:String(b.keyword),action:b.action,value:b.value||'',enabled:true,sourceTemplateId:null};
    S.rules.push(r);save();return json(res,200,{rule:r})}
  if(p==='/api/tickets'&&req.method==='POST'){const co=coGuard(b.companyId);if(!co)return;
    const priority=SLA_HOURS[b.priority]?b.priority:'normal';
    const slaHours=Number(b.slaHours)>0?Number(b.slaHours):SLA_HOURS[priority];
    const createdAt=Number(b.createdAt)||now();
    const t={id:id(),companyId:co.id,conversationId:b.conversationId||null,title:b.title||'تذكرة دعم',
      priority,status:'open',assigneeId:b.assigneeId||null,slaHours,createdAt,dueAt:createdAt+slaHours*3600e3};
    S.tickets.push(t);save();return json(res,200,{ticket:ticketView(t)})}
  if(p==='/api/tickets/update'&&req.method==='POST'){const t=S.tickets.find(x=>x.id===b.ticketId);
    if(!t||!coGuard(t.companyId))return;
    if(b.status&&!['open','pending','closed'].includes(b.status))return json(res,400,{error:'حالة غير معروفة'});
    if(b.status)t.status=b.status;if('assigneeId' in b)t.assigneeId=b.assigneeId||null;
    save();return json(res,200,{ticket:ticketView(t)})}
  if(p==='/api/contacts'&&req.method==='POST'){const co=coGuard(b.companyId);if(!co)return;
    const c={id:id(),companyId:co.id,name:b.name||'جهة اتصال',contact:b.contact||'',
      stage:STAGES.includes(b.stage)?b.stage:'new',notes:b.notes||''};
    S.contacts.push(c);save();return json(res,200,{contact:c})}
  if(p==='/api/contacts/update'&&req.method==='POST'){const c=S.contacts.find(x=>x.id===b.contactId);
    if(!c||!coGuard(c.companyId))return;
    if(b.stage&&!STAGES.includes(b.stage))return json(res,400,{error:'مرحلة غير معروفة'});
    if(b.stage)c.stage=b.stage;if(b.notes!=null)c.notes=String(b.notes);
    save();return json(res,200,{contact:c})}
  if(p==='/api/analytics'){const co=coGuard(url.searchParams.get('companyId')||b.companyId);if(!co)return;
    return json(res,200,{analytics:analytics(co.id)})}
  // Internal marketplace: clone approved templates; publish -> pending moderation.
  if(p==='/api/marketplace/publish'&&req.method==='POST'){
    if(!['agent','workflow'].includes(b.kind)||!b.name)return json(res,400,{error:'نوع (agent/workflow) واسم مطلوبان'});
    const price=Math.max(0,Number(b.price)||0);
    const commissionPct=Math.min(90,Math.max(0,Number(b.commissionPct)||0));
    const t={id:id(),kind:b.kind,name:String(b.name),description:String(b.description||''),
      payload:b.payload&&typeof b.payload==='object'?b.payload:{},
      price,commissionPct,status:'pending',publisherId:me.id,builtin:false,clones:0,
      note:'الدفع تجريبي (test mode) فقط — لا تُحصّل مبالغ حقيقية في هذا التصدير'};
    S.templates.push(t);save();return json(res,200,{template:t,note:'نُشر بانتظار مراجعة الإدارة (pending) قبل ظهوره للجميع'})}
  if(p==='/api/marketplace/moderate'&&req.method==='POST'){
    if(me.role!=='superadmin')return json(res,403,{error:'مراجعة السوق للإدارة العامة فقط'});
    const t=S.templates.find(x=>x.id===b.templateId);if(!t)return json(res,404,{error:'قالب غير موجود'});
    t.status=b.approve?'approved':'rejected';save();return json(res,200,{template:t})}
  if(p==='/api/marketplace/clone'&&req.method==='POST'){const co=coGuard(b.companyId);if(!co)return;
    const t=S.templates.find(x=>x.id===b.templateId);
    if(!t||t.status!=='approved')return json(res,404,{error:'القالب غير متاح للاستنساخ (غير موجود أو بانتظار المراجعة)'});
    let created;
    if(t.kind==='agent'){created={id:id(),companyId:co.id,name:t.name,persona:(t.payload&&t.payload.persona)||'',sourceTemplateId:t.id};
      S.agents.push(created);}
    else{const pl=t.payload||{};created={id:id(),companyId:co.id,keyword:pl.keyword||'',action:['tag','assign','draft'].includes(pl.action)?pl.action:'tag',
      value:pl.value||'',enabled:true,sourceTemplateId:t.id};S.rules.push(created);}
    t.clones=(t.clones||0)+1;save();
    return json(res,200,{created,template:{id:t.id,name:t.name,price:t.price,commissionPct:t.commissionPct,clones:t.clones},
      note:t.price>0?'سُجّل الاستنساخ في وضع الدفع التجريبي فقط — لم يُحصّل مبلغ حقيقي':'قالب مجاني، تم الاستنساخ'})}
  return json(res,404,{error:'غير موجود'});
  }catch(e){return json(res,500,{error:String(e.message||e)})}
}
module.exports=handler;
module.exports._test={draftReply,applyRules,analytics,ticketView,tokens,CHANNELS,STAGES,SLA_HOURS,getState:()=>S};
