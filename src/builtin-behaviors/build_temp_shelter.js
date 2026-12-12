/**
 * 内置一次性 Task 脚本：黄昏/夜晚安全备援与临时庇护所搭建（build_temp_shelter）。
 */

export const meta = {
  name: 'build_temp_shelter',
  description: '黄昏/夜晚临时庇护所备援：优先进已有掩体或床，其次合床入睡，纯野外挖山洞（2x2x3/1x2x2）或搭封闭火把小屋。',
  params: {
    searchRadius: { type: 'number', default: 14, description: '搜索掩体/建址半径（格，4–24）' },
    trySleep: { type: 'boolean', default: true, description: '夜晚或雷暴有床时是否入睡' },
    placeTorches: { type: 'boolean', default: true, description: '搭好庇护所后是否插火把' },
    preferBurrow: { type: 'boolean', default: true, description: '纯野外是否优先山体挖洞' },
    allowExistingCover: { type: 'boolean', default: true, description: '是否优先进已有掩体或床；设 false/forceBuild=true 则强制新建' },
    forceBuild: { type: 'boolean', default: false, description: '设 true 时直接新建山洞或小屋' },
  },
};

const WOODS='oak birch spruce jungle acacia dark_oak mangrove cherry pale_oak'.split(' ');
const WSET=new Set(WOODS),DSET=new Set([...WOODS,'bamboo','crimson','warped']);
const logP=(n)=>n==='bamboo_block'?'bamboo_planks':(n?.endsWith('_log')&&WSET.has(n.slice(0,-4))?`${n.slice(0,-4)}_planks`:null);
const logY=(n)=>n==='bamboo_block'?2:4;
const doorFor=(p)=>p?.endsWith('_planks')&&DSET.has(p.slice(0,-7))?`${p.slice(0,-7)}_door`:null;
const CHEAP='cobblestone cobbled_deepslate dirt coarse_dirt snow_block netherrack blackstone bamboo_planks stone andesite diorite granite tuff deepslate sandstone red_sandstone bamboo_block crimson_planks warped_planks'.split(' ').concat(WOODS.map((w)=>`${w}_planks`),WOODS.map((w)=>`${w}_log`));
const CHEAP_SET=new Set(CHEAP);
const clamp=(v,lo,hi)=>Math.min(hi,Math.max(lo,v));
const ipos=(p)=>({x:Math.floor(p.x),y:Math.floor(p.y),z:Math.floor(p.z)});
const cpos=(p)=>({x:Math.floor(p.x)+0.5,y:Math.floor(p.y),z:Math.floor(p.z)+0.5});
const okR=(r)=>Boolean(r)&&r.ok!==false&&(!r.outcome||r.outcome==='success'),abOut=()=>({ok:false,outcome:'aborted',reason:'aborted'});
const AB={aborted:true},ISM='insufficient_shelter_materials',PPS='protected_player_structure',NSS='no_safe_shelter_spot',SI='shelter_incomplete',CRT='cannot_reach_crafting_table',PSN='player_structure_nearby',ULT='unloaded_terrain',CRB='cannot_reach_burrow',BI='burrow_incomplete',SPM='self_position_missing';
const isP=(r)=>r===PPS||r==='protected_zone'||r==='functional_anchor'||r==='artificial_building';
const isFn=(x)=>typeof x==='function',isNum=(x)=>typeof x==='number',okOut=(o)=>({ok:true,outcome:'success',...o});
const fail=(reason,extra)=>({ok:false,reason,...extra}),failOut=(reason,extra={})=>({ok:false,outcome:'failure',reason,...extra});
const isDoor=(n)=>typeof n==='string'&&n!=='iron_door'&&(n==='wooden_door'||n.endsWith('_door'));
const isBed=(n)=>typeof n==='string'&&(n==='bed'||n.endsWith('_bed'));
const hDist=(a,b)=>Math.hypot(a.x-b.x,a.z-b.z),pickBlk=(cnt)=>CHEAP.find((b)=>(cnt[b]||0)>0)||null;
const isNight=(v)=>Boolean(v&&((isNum(v.timeOfDay)&&v.timeOfDay>=12542&&v.timeOfDay<=23458)||(v.isRaining&&isNum(v.thunderState)&&v.thunderState>0)));
const isCover=(v)=>Boolean(v&&(typeof v.enclosedSheltered==='boolean'?v.enclosedSheltered:v.sheltered===true));
const bedOut=(b)=>okOut({tier:'L2_crafted_bed',status:b.slept?'sheltered_sleeping':'bed_placed',position:b.bedPosition,bedItem:b.bedItem,slept:b.slept,builtNewStructure:false,placedBlockCount:0,doorPlaced:false});
const mv=(api,pos,d,ms=5000)=>api.actions.moveNear({position:pos,distance:d,timeoutMs:ms});
const pKey=(p)=>`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`,isPU=(uc,p)=>Boolean(uc?.pK?.has(pKey(p)));
const ES={requireEnclosedShelter:true,requireSheltered:true,requireLineOfSight:false};
const gtV=(api)=>api.sense.vitals(),plB=(api,pos,itemName,ex)=>api.actions.place({position:pos,itemName,...(ex&&typeof ex==='object'?ex:{})}),crI=(api,o)=>api.actions.craft(o);
const cardinalToward=(from,to)=>{if(!from||!to)return'';const dx=Math.floor(to.x)-Math.floor(from.x),dz=Math.floor(to.z)-Math.floor(from.z);if(dx===0&&dz===0)return'';return Math.abs(dx)>=Math.abs(dz)?(dx>0?'east':'west'):(dz>0?'south':'north');};
async function mvR(api,pos,d,ms=5000){
const v=isFn(api.sense?.vitals)?await gtV(api):null;if(api.aborted)return abOut();
if(v?.position&&d>0.5){
const dist=Math.hypot(v.position.x-pos.x,v.position.y-pos.y,v.position.z-pos.z);
if(dist>22){const r=22/dist,n2=(x)=>Number(x.toFixed(2)),hr=await api.actions.moveNear({position:{x:n2(v.position.x+(pos.x-v.position.x)*r),y:n2(v.position.y+(pos.y-v.position.y)*r),z:n2(v.position.z+(pos.z-v.position.z)*r)},finalPosition:pos,distance:3.5,timeoutMs:12000});if(api.aborted)return abOut();if(!okR(hr)&&(hr?.reason==='out_of_autonomy_radius'||hr?.reason==='halted'||hr?.reason==='interrupted'||hr?.reason==='recovering'))return hr;}
}
return await mv(api,pos,d,ms);
}
async function go(api,pos,d,reason,keep=false,ms=5000){const m=d<=0.5?await mv(api,pos,d,ms):await mvR(api,pos,d,ms);return api.aborted?AB:(okR(m)?null:fail(keep&&m?.reason?m.reason:reason));}
async function setDoor(api,pos,ds){const act=api.actions.activateBlock;if(!isFn(act))return{aborted:api.aborted,ok:false};const r=await act({position:pos,desiredState:ds});return{aborted:api.aborted,ok:!api.aborted&&okR(r)&&(typeof r.open!=='boolean'||r.open===(ds==='open'))};}
async function sSpot(api,around,o={}){const fs=api.sense.findSafeSpot;if(!isFn(fs))return null;const s=await fs({around,minRadius:1,requireAirFeet:true,...o});return api.aborted?AB:s;}
async function tSlp(api,pos,v){return(!isNight(v)||!isFn(api.actions.sleep))?false:okR(await api.actions.sleep({position:pos}));}
const putT=async(api,list,inv,pb)=>{let n=0;for(const t of list){if(await pTorch(api,t,inv,true)){n+=1;pb.push({block:inv.torch,position:t});}if(api.aborted)return-1;}return n;};
function sInv(inv){
const items=inv?.readable&&Array.isArray(inv.items)?inv.items:[],cnt={},sPot={},sLog={};
let torch=null,tCnt=0,bed=null,door=null,tbl=0,wool=null,planks=0,lTot=0,cPlk=0,nonLog=0;
for(const it of items){
if(!it||typeof it.name!=='string'||!(it.count>0))continue;
const n=it.name,c=it.count;cnt[n]=(cnt[n]||0)+c;
if(n==='torch'||n==='soul_torch'){torch??=n;tCnt+=c;}
if(isBed(n))bed??=n;if(isDoor(n))door??=n;if(n==='crafting_table')tbl+=c;
}
const pick=Array.isArray(inv?.tools)&&inv.tools.some((t)=>t?.category==='pickaxe'&&!((t.tier==='iron'||t.tier==='diamond'||t.tier==='netherite'||t.enchanted)&&isNum(t.remainingDurability)&&t.remainingDurability<=3));
for(const k of Object.keys(cnt)){
const c=cnt[k],tp=logP(k);
if(k.endsWith('_wool')&&c>=3&&(!wool||c>wool.count))wool={woolItem:k,bedItem:`${k.slice(0,-5)}_bed`,count:c};
if(k.endsWith('_planks')){planks+=c;sPot[k]=(sPot[k]||0)+c;}
if(tp){const y=logY(k);lTot+=c;cPlk+=c*y;sPot[tp]=(sPot[tp]||0)+c*y;sLog[tp]??=k;}else if(CHEAP_SET.has(k))nonLog+=c;
}
return{cnt,torch,tCnt,bed,door,tbl,pick,wool,planks,lTot,cPlk,nonLog,cheap:nonLog+lTot,totPot:nonLog+cPlk,sPot,sLog};
}
function pickHM(inv,hasTbl){
let dPlk=null,dCost=0,canD=Boolean(inv.door);
if(!canD){const nt=!hasTbl&&inv.tbl<=0;for(const sp of Object.keys(inv.sPot).sort((a,b)=>inv.sPot[b]-inv.sPot[a]))if((inv.sPot[sp]||0)>=(nt?10:6)&&doorFor(sp)){dPlk=sp;dCost=nt?10:6;canD=true;break;}}
const rem=inv.totPot-dCost;
return canD&&rem>=23?{mode:'full_door',dPlk,need:23,needD:!inv.door}:canD&&rem>=15?{mode:'compact_door',dPlk,need:15,needD:!inv.door}:inv.totPot>=25?{mode:'full_sealed',dPlk:null,need:25,needD:false}:inv.totPot>=13?{mode:'compact_sealed',dPlk:null,need:13,needD:false}:null;
}
async function rInv(api,fb){const raw=isFn(api.sense.inventory)?await api.sense.inventory():null;return api.aborted?null:(raw?sInv(raw):(fb||sInv(null)));}
async function fUt(api,k,maxD=48,ex={}){
if(isFn(api.sense.findUtilityBlock)){const f=await api.sense.findUtilityBlock({kind:k,maxDistance:maxD,includeBaseAnchor:true,...ex});if(api.aborted)return AB;if(f?.found&&f.position)return f;}
if(isFn(api.sense.worldLedger)){const wl=await api.sense.worldLedger({action:'find_base_utility',kind:k,maxDistance:maxD});if(api.aborted)return AB;if(wl?.ok&&wl.found&&wl.match?.position)return{found:true,kind:k,name:wl.match.kind||k,position:wl.match.position,distance:wl.match.distance,isFixedBase:true,source:'base_ledger',baseName:wl.match.baseName};}
return null;
}
async function cBU(api){
const uc={pK:new Set(),fK:new Set(),bed:null,door:null,crafting_table:null,furnace:null,bA:null};
const add=(k,p,fx)=>{if(!p)return;const ip=ipos(p),s=pKey(ip);uc.pK.add(s);if(k==='door')uc.pK.add(pKey({x:ip.x,y:ip.y+1,z:ip.z}));if(fx){uc.fK.add(s);if(k==='door')uc.fK.add(pKey({x:ip.x,y:ip.y+1,z:ip.z}));}};
for(const k of['bed','door','crafting_table','furnace']){
let u=null;
if(isFn(api.sense.findUtilityBlock)){const f=await api.sense.findUtilityBlock({kind:k,maxDistance:48,includeBaseAnchor:true});if(api.aborted)return AB;if(f?.found&&f.position){u=f;add(k,f.position,f.isFixedBase===true||f.source==='base_ledger');}}
if(isFn(api.sense.worldLedger)){const wl=await api.sense.worldLedger({action:'find_base_utility',kind:k,maxDistance:48});if(api.aborted)return AB;if(wl?.ok&&wl.found&&wl.match?.position){const w={found:true,kind:k,name:wl.match.kind||k,position:wl.match.position,distance:wl.match.distance,isFixedBase:true,source:'base_ledger',baseName:wl.match.baseName};add(k,w.position,true);uc.bA??=w;u??=w;}}
if(u&&(u.isFixedBase===true||u.source==='base_ledger'))uc.bA??=u;
uc[k]=u;
}
return uc;
}
async function nearTbl(api,uc){if(uc?.crafting_table?.found&&uc.crafting_table.position)return uc.crafting_table;const f=await fUt(api,'crafting_table',48);return f===AB?AB:(f?.found&&f.position?f:null);}
async function rcT(api,pos,uc){
if(!pos||api.aborted||!isFn(api.actions.reclaimUtility)||uc?.fK?.has(pKey(pos))||isPU(uc,pos))return;
try{const v=isFn(api.sense?.vitals)?await gtV(api):null;if(api.aborted)return;if(v?.position&&hDist(v.position,pos)>3.5){await mv(api,pos,2.5,8000);if(api.aborted)return;}await api.actions.reclaimUtility({position:pos,kind:'crafting_table'});}catch{}
}
async function expLogs(api,inv,need){let cur=inv;for(const lg of Object.keys(cur.cnt)){const tp=logP(lg);if(!tp||!(cur.cnt[lg]>0)||cur.nonLog>=need)continue;const y=logY(lg),n=Math.min(cur.cnt[lg],Math.ceil((need-cur.nonLog)/y));if(n<=0)continue;const cr=await crI(api,{itemName:tp,count:n*y});if(api.aborted)return AB;if(okR(cr)){const nx=await rInv(api,cur);if(!nx)return AB;cur=nx;}}return cur;}
const spotF=(o,los)=>({...(o?.requireSheltered?{requireSheltered:true}:{}),...((los??o?.requireLineOfSight)?{requireLineOfSight:true}:{})});
const fSet=(p)=>{const s=new Set();if(!p||!isNum(p.x)||!isNum(p.y)||!isNum(p.z))return s;const x0=Math.floor(p.x-0.3+1e-6),x1=Math.floor(p.x+0.3-1e-6),z0=Math.floor(p.z-0.3+1e-6),z1=Math.floor(p.z+0.3-1e-6);const ys=[Math.floor(p.y+1e-5)-1];if(p.y-Math.floor(p.y)>0.15)ys.push(Math.floor(p.y));for(const y of ys)for(let x=x0;x<=x1;x++)for(let z=z0;z<=z1;z++)s.add(`${x},${y},${z}`);return s;};
const mkBounds=(pts,label)=>{let minX=Infinity,minY=Infinity,minZ=Infinity,maxX=-Infinity,maxY=-Infinity,maxZ=-Infinity;for(const q of pts){if(!q||!isNum(q.x)||!isNum(q.y)||!isNum(q.z))continue;const x=Math.floor(q.x),y=Math.floor(q.y),z=Math.floor(q.z);if(x<minX)minX=x;if(y<minY)minY=y;if(z<minZ)minZ=z;if(x>maxX)maxX=x;if(y>maxY)maxY=y;if(z>maxZ)maxZ=z;}return Number.isFinite(minX)?{min:{x:minX,y:minY,z:minZ},max:{x:maxX,y:maxY,z:maxZ},label}:null;};
async function dAll(api,list,autoEq,chkP,uc){
let dug=0;const rem=[],arr=list||[];let ft=null;
if(chkP&&arr.length>0&&isFn(api.sense?.vitals)){const v=await gtV(api);if(api.aborted)return AB;ft=fSet(v?.position);}
for(const p of arr){if(api.aborted)return AB;const ip=ipos(p);if(chkP&&isPU(uc,ip))return{blockedByProtected:true};if(ft&&ft.has(`${ip.x},${ip.y},${ip.z}`)){rem.push(p);continue;}const r=await api.actions.dig({position:p,autoEquipTool:autoEq});if(api.aborted)return AB;if(okR(r))dug+=1;else if(chkP&&isP(r?.reason))return{blockedByProtected:true,...(typeof r?.detail==='string'&&r.detail!==''?{detail:r.detail}:{})};else rem.push(p);}
return{dug,rem};
}
async function apSite(api,pl,tol,ec,uc){
const clr=pl.clearPositions||[];let rem=clr;
if(clr.length>0){await mv(api,pl.outsidePos,2.5,6500);if(api.aborted)return AB;const r1=await dAll(api,clr,false,true,uc);if(r1.aborted||r1.blockedByProtected)return r1;rem=r1.rem;}
const e=await go(api,pl.outsidePos,tol,ec,false,6500);if(e)return e;
if(rem.length>0){const r2=await dAll(api,rem,false,true,uc);if(r2.aborted||r2.blockedByProtected)return r2;}
return null;
}
async function ensTbl(api,inv,o,uc){
const cur=await nearTbl(api,uc);if(cur===AB)return AB;
if(cur?.position)return{ok:true,position:cur.position,tmp:false,isFixedBase:Boolean(cur.isFixedBase)};
if(inv.tbl<=0){if(inv.planks+inv.cPlk<4)return fail('missing_crafting_table');const cr=await crI(api,{itemName:'crafting_table',count:1,autoExpandBase:true});if(api.aborted)return AB;if(!okR(cr))return fail(cr?.reason||'craft_table_failed');}
const v=await gtV(api);if(api.aborted)return AB;const bp=o?.around??v?.position;if(!bp)return fail(SPM);
const ac=o?.avoidCenter?ipos(o.avoidCenter):null,ao=o?.avoidOutside?ipos(o.avoidOutside):null;
const blk=(p)=>{const i=ipos(p);return Boolean((ac&&Math.max(Math.abs(i.x-ac.x),Math.abs(i.z-ac.z))<=1)||(ao&&i.x===ao.x&&i.z===ao.z)||isPU(uc,i));};
let pos=null;
for(const a of(ac?[{x:bp.x*2-ac.x,y:bp.y,z:bp.z*2-ac.z},bp]:[bp])){const sp=await sSpot(api,a,{maxRadius:o?.maxRadius??4,avoidSelfRadius:1.15,...spotF(o)});if(sp===AB)return AB;if(sp?.found&&sp.position&&!blk(sp.position)){pos=sp.position;break;}}
if(!pos)return fail('no_safe_spot_for_table');
const d=v?.position?hDist(v.position,pos):0;
if(v?.position&&d>4.0){const ux=(v.position.x-pos.x)/d,uz=(v.position.z-pos.z)/d;const e=await go(api,{x:Number((pos.x+ux*2.2).toFixed(2)),y:pos.y,z:Number((pos.z+uz*2.2).toFixed(2))},1.0,'cannot_reach_table_spot',true,4500);if(e)return e;}
const pl=await plB(api,pos,'crafting_table');
return api.aborted?AB:(okR(pl)?{ok:true,position:pl.position||pos,tmp:true,isFixedBase:false}:fail(pl?.reason||'place_table_failed'));
}
async function pTorch(api,pos,inv,force,adj=false){
if(!inv.torch||inv.tCnt<=0)return false;
if(!force&&isFn(api.sense.lightAt)){const l=await api.sense.lightAt({position:pos});if(api.aborted||(l?.known&&isNum(l.combined)&&l.combined>7))return false;}
const b=ipos(pos),cs=adj?[b,...[1,-1].flatMap((d)=>[{x:b.x+d,y:b.y,z:b.z},{x:b.x,y:b.y,z:b.z+d}])]:[b];
for(const c of cs){if(api.aborted)return false;const r=await plB(api,c,inv.torch);if(api.aborted)return false;if(okR(r)){inv.tCnt-=1;return true;}}
return false;
}
async function ensBed(api,inv,o,uc){
if(inv.bed)return{ok:true,bedItem:inv.bed,inv};if(!inv.wool)return fail('insufficient_wool');
const ex=await nearTbl(api,uc);if(ex===AB)return AB;
if(inv.planks+inv.cPlk<3+((ex||inv.tbl>0)?0:4))return fail('insufficient_planks_for_bed');
const tbl=await ensTbl(api,inv,o,uc);if(tbl.aborted||!tbl.ok)return tbl;
try{
const e=await go(api,tbl.position,3.0,CRT,false,14000);if(e)return e;
const cr=await crI(api,{itemName:inv.wool.bedItem,count:1,autoExpandBase:true,tablePos:tbl.position});if(api.aborted)return AB;
if(!okR(cr))return fail(cr?.reason||'craft_bed_failed');
const nx=await rInv(api,inv);return!nx?AB:{ok:true,bedItem:nx.bed||inv.wool.bedItem,inv:nx};
}finally{if(tbl.tmp)await rcT(api,tbl.position,uc);}
}
async function cPBed(api,inv,slpOn,vN,orig,o,uc){
const prep=await ensBed(api,inv,o,uc);if(prep.aborted||!prep.ok)return prep;
const v=await gtV(api);if(api.aborted)return AB;const vp=v?.position,ctr=o?.around??vp??orig??vN?.position;if(!ctr)return fail(SPM);
const sp=await sSpot(api,ctr,{maxRadius:o?.maxRadius??4,avoidSelfRadius:o?.requireSheltered?0.5:1.15,...spotF(o)});
if(sp===AB)return AB;if(!sp?.found||!sp.position)return fail('no_safe_spot_for_bed');if(isPU(uc,sp.position))return fail(PPS);
const sc=cpos(sp.position),inB=(a,b)=>Math.abs(a.x-b.x)<0.85&&Math.abs(a.z-b.z)<0.85;
if(o?.requireSheltered||(vp?hDist(vp,sp.position):0)>4.0||(vp&&inB(vp,sc))){
const s2=await sSpot(api,sp.position,{minRadius:1.5,maxRadius:2.5,avoidSelfRadius:0,...spotF(o,true)});if(s2===AB)return AB;
const st=s2?.found&&s2.position?s2.position:(o?.around&&!inB(o.around,sc)?o.around:null);if(!st)return fail('cannot_reach_bed_spot');
if(vp&&hDist(vp,st)>0.15){const e=await go(api,st,0.15,'cannot_reach_bed_spot',true);if(e)return e;}
}
const pl=await plB(api,sp.position,prep.bedItem);if(api.aborted)return AB;if(!okR(pl))return fail(pl?.reason||'place_bed_failed');
const bPos=ipos(pl.position||sp.position);let slept=false;
if(slpOn&&isNight(v??vN)&&isFn(api.actions.sleep)){await mv(api,bPos,2.0);if(api.aborted)return AB;slept=await tSlp(api,bPos,v??vN);if(api.aborted)return AB;}
return{ok:true,bedItem:prep.bedItem,bedPosition:bPos,slept};
}
async function pHut(api,inv,pl,bm,uc){
let cur=inv,dIt=bm.needD?null:cur.door;
if(bm.needD){
const ex=await nearTbl(api,uc);if(ex===AB)return AB;
const pn=bm.dPlk,dl=pn?cur.sLog[pn]:null,resv=(ex||cur.tbl>0)?0:(dl&&(cur.sPot[pn]||0)>=10?4:0);
if(pn&&dl&&(cur.cnt[pn]||0)<6+resv){const y=logY(dl),n=Math.min(cur.cnt[dl]||0,Math.ceil((6+resv-(cur.cnt[pn]||0))/y));if(n>0){const cr=await crI(api,{itemName:pn,count:n*y});if(api.aborted)return AB;if(okR(cr)){const nx=await rInv(api,cur);if(!nx)return AB;cur=nx;}}}
const dName=doorFor(pn);if(!dName||(cur.cnt[pn]||0)<6)return fail(ISM,{missing:'wooden_door_or_6_planks',inv:cur});
const tbl=await ensTbl(api,cur,pl?{avoidCenter:pl.center,avoidOutside:pl.outsidePos}:undefined,uc);if(tbl.aborted||!tbl.ok)return tbl;
try{
const e=await go(api,tbl.position,3.0,CRT,false,14000);if(e)return{...e,inv:cur};
const cd=await crI(api,{itemName:dName,count:3,autoExpandBase:true,tablePos:tbl.position});if(api.aborted)return AB;if(!okR(cd))return fail(cd?.reason||ISM,{inv:cur});
const nx=await rInv(api,cur);if(!nx)return AB;cur=nx;dIt=cur.door||dName;
}finally{if(tbl.tmp)await rcT(api,tbl.position,uc);}
}
if(cur.nonLog<bm.need){cur=await expLogs(api,cur,bm.need);if(cur.aborted)return AB;}
return cur.cheap<bm.need?fail(ISM,{missing:'building_blocks',inv:cur}):{ok:true,mode:bm.mode,doorItem:(bm.mode==='full_door'||bm.mode==='compact_door')?dIt:null,inv:cur};
}
async function pAll(api,list,invS,pb,uc){
let rem=list,cur=invS,tot=0;
for(let p=0;p<2&&rem.length>0;p++){
const nxL=[];
for(const pos of rem){if(api.aborted)return AB;if(isPU(uc,pos))return{blockedByProtected:true};const blk=pickBlk(cur.cnt);if(!blk){nxL.push(pos);continue;}const r=await plB(api,pos,blk);if(api.aborted)return AB;if(okR(r)){pb.push({block:blk,position:pos});cur.cnt[blk]-=1;tot+=1;}else if(isP(r?.reason))return{blockedByProtected:true,...(typeof r?.detail==='string'&&r.detail!==''?{detail:r.detail}:{})};else nxL.push(pos);}
rem=nxL;if(rem.length>0&&p===0){cur=await rInv(api);if(!cur||api.aborted)return AB;}
}
return{count:tot,ok:tot===list.length};
}
async function clrD(api,outP,doorP){const v=await gtV(api);if(api.aborted)return AB;if(v?.position&&hDist(v.position,{x:doorP.x+0.5,z:doorP.z+0.5})<1.35){await mv(api,outP,0.2,4500);if(api.aborted)return AB;}return{ok:true};}
async function eSeal(api,inv,dP,iP,dIt,fbP,pb,eErr,keepE,sErr,reqD,uc){
let dPl=false;const dFacing=cardinalToward(dP,iP);
if(dIt){if(isPU(uc,dP))return{blockedByProtected:true};const dr=await plB(api,dP,dIt,dFacing?{facing:dFacing}:undefined);if(api.aborted)return AB;if(okR(dr)){dPl=true;pb.push({block:dIt,position:dP});let op=await setDoor(api,dP,'open');if(op.aborted)return AB;if(!op.ok){op=await setDoor(api,dP,'open');if(op.aborted)return AB;}}else if(reqD)return fail(dr?.reason||'place_door_failed');}
const eIn=await go(api,iP,0.15,eErr,keepE);if(eIn)return eIn;let sealedD=false;
if(dPl){let cl=await setDoor(api,dP,'closed');if(cl.aborted)return AB;if(!cl.ok){cl=await setDoor(api,dP,'closed');if(cl.aborted)return AB;}sealedD=cl.ok;if(!sealedD&&reqD)return fail(sErr);}
if(!sealedD&&fbP.length>0){
if(dPl){const dd=await dAll(api,[dP],false,true,uc);if(dd.aborted||dd.blockedByProtected)return dd;if(dd.dug>0)pb.pop();}
let fInv=await rInv(api,inv);if(!fInv)return AB;if(fInv.cheap<fbP.length&&fInv.totPot>=fbP.length){fInv=await expLogs(api,fInv,fbP.length);if(fInv.aborted)return AB;}
const ss=await pAll(api,fbP,fInv,pb,uc);if(ss.aborted||ss.blockedByProtected)return ss;if(!ss.ok)return fail(sErr);
}
return{ok:true,doorPlaced:dPl&&sealedD};
}
async function rBurrow(api,pl,invS,tor,slp,uc){
const seals=pl.sealPositions||[],fb=pl.doorSealFallbackPositions||[],req=seals.length+(invS.door?0:fb.length);if(invS.totPot<req)return fail(ISM,{missing:'burrow_seal_blocks'});
const ap=await apSite(api,pl,0.35,CRB,uc);if(ap)return ap;const dRes=await dAll(api,pl.digPositions,true,true,uc);if(dRes.aborted||dRes.blockedByProtected)return dRes;if(dRes.dug<pl.digPositions.length)return fail(BI);
let inv=await rInv(api,invS);if(!inv)return AB;const pb=[];let walked=false,bedItem=null,bedPosition=null,slept=false;const wantBed=slp&&seals.length>0;
if(wantBed&&!inv.bed&&inv.wool){const exT=await nearTbl(api,uc);if(exT===AB)return AB;if(inv.totPot-req>=3+(exT||inv.tbl>0?0:4)){const pre=await ensBed(api,inv,{around:pl.outsidePos,avoidCenter:pl.insidePos,avoidOutside:pl.outsidePos,maxRadius:4},uc);if(pre.aborted)return AB;if(pre.ok)inv=pre.inv;walked=true;}}
if(walked||(wantBed&&inv.bed)){const e2=await go(api,pl.outsidePos,0.35,CRB,false,14000);if(e2)return e2;}
if(wantBed&&inv.bed){const dp=pl.doorPos,s0=seals[0],bf={x:Math.floor(pl.insidePos.x)+s0.x-dp.x,y:dp.y,z:Math.floor(pl.insidePos.z)+s0.z-dp.z};const bFacing=cardinalToward(dp,pl.insidePos);if(!isPU(uc,bf)){const pB=await plB(api,bf,inv.bed,bFacing?{facing:bFacing}:undefined);if(api.aborted)return AB;if(okR(pB)){bedItem=inv.bed;bedPosition=ipos(pB.position||bf);pb.push({block:bedItem,position:bedPosition});}}}
if(inv.cheap<req){inv=await expLogs(api,inv,req);if(inv.aborted)return AB;}
if(seals.length>0){const sr=await pAll(api,seals,inv,pb,uc);if(sr.aborted||sr.blockedByProtected)return sr;if(!sr.ok)return fail(BI);}
if((await clrD(api,pl.outsidePos,pl.doorPos)).aborted)return AB;inv=await rInv(api,inv);if(!inv)return AB;
let tp=0;const isCB=pl.burrowStyle==='compact';if(tor&&isCB){tp=await putT(api,pl.torchPositions,inv,pb);if(tp<0)return AB;}
const ent=await eSeal(api,inv,pl.doorPos,pl.insidePos,inv.door,fb,pb,'cannot_enter_burrow',false,BI,false,uc);if(ent.aborted||ent.blockedByProtected||!ent.ok)return ent;
if(tor&&!isCB){const n=await putT(api,pl.torchPositions,inv,pb);if(n<0)return AB;tp+=n;}
if(slp&&bedPosition&&isFn(api.actions.sleep)){const vp=await gtV(api);if(api.aborted)return AB;slept=await tSlp(api,bedPosition,vp);if(api.aborted)return AB;}
const vf=await gtV(api);if(api.aborted)return AB;if(!slept&&!isCover(vf))return fail('burrow_not_sheltered');
const z0=pl.zoneBounds,zoneBounds=z0?mkBounds([z0.min,z0.max,...pb.map((b)=>b.position)],z0.label||'temp_shelter_burrow'):mkBounds([...(pl.digPositions||[]),...seals,...fb,pl.doorPos,pl.doorPos?{x:pl.doorPos.x,y:pl.doorPos.y+1,z:pl.doorPos.z}:null,pl.insidePos,...pb.map((b)=>b.position)],'temp_shelter_burrow');
return okOut({tier:'L3_hillside_burrow',status:slept?'sheltered_sleeping':'sheltered',shelterKind:'alcove_burrow',position:ipos(pl.insidePos),dugCount:dRes.dug,torchesPlaced:tp,doorPlaced:ent.doorPlaced,slept,bedItem,bedPosition,builtNewStructure:true,placedBlockCount:pb.length,placedBlocks:pb,...(zoneBounds?{zoneBounds}:{})});
}
async function rHut(api,pl,invS,tor,uc){
const ex=await nearTbl(api,uc);if(ex===AB)return AB;const bm=pickHM(invS,Boolean(ex));if(!bm)return fail(ISM,{missing:'building_blocks',inv:invS});
let act=null,lAp=null;for(const c of[pl,...(Array.isArray(pl.alternatives)?pl.alternatives:[])]){const ap=await apSite(api,c,0.25,NSS,uc);if(ap?.aborted||ap?.blockedByProtected)return ap;if(!ap){act=c;break;}lAp=ap;}
if(!act)return lAp||fail(NSS);
let prep=await pHut(api,invS,act,bm,uc);if(prep.aborted)return AB;
if(!prep.ok&&bm.needD){const fI=await rInv(api,prep.inv||invS);if(!fI)return AB;const fb=fI.totPot>=25?{mode:'full_sealed',dPlk:null,need:25,needD:false}:fI.totPot>=13?{mode:'compact_sealed',dPlk:null,need:13,needD:false}:null;if(fb)prep=await pHut(api,fI,act,fb,uc);}
if(prep.aborted||!prep.ok)return prep;if(bm.needD){const eb=await go(api,act.outsidePos,0.25,NSS,false,14000);if(eb)return eb;}
const inv=prep.inv;if((await clrD(api,act.outsidePos,act.doorPos)).aborted)return AB;
const isC=prep.mode==='compact_door'||prep.mode==='compact_sealed',isDl=prep.mode==='full_sealed'||prep.mode==='compact_sealed';let blks=null;
if(isC&&act.center&&act.doorPos){const cx=Math.floor(act.center.x),fy=Math.floor(act.center.y),cz=Math.floor(act.center.z),fx=Math.floor(act.doorPos.x)-cx,fz=Math.floor(act.doorPos.z)-cz;if(Math.abs(fx)+Math.abs(fz)===1){const px=-fz,pz=fx,pts=[[0,0,-1],[0,1,-1],[-1,0,0],[-1,1,0],[1,0,0],[1,1,0],[0,2,-1],[-1,2,0],[1,2,0],[0,2,0],[0,2,1]];if(!isDl)pts.push([-1,0,1],[-1,1,1],[1,0,1],[1,1,1]);blks=pts.map(([r,u,f])=>({x:cx+r*px+f*fx,y:fy+u,z:cz+r*pz+f*fz}));}}
blks??=[...act.wallPositions,...act.roofPositions];
const pb=[],sr=await pAll(api,blks,inv,pb,uc);if(sr.aborted||sr.blockedByProtected)return sr;if(!sr.ok)return fail(SI);
let tp=0;if(tor&&(await pTorch(api,act.interiorTorchPos,inv,true))){tp+=1;pb.push({block:inv.torch,position:act.interiorTorchPos});}
if(api.aborted)return AB;if(!isDl&&prep.doorItem&&(await clrD(api,act.outsidePos,act.doorPos)).aborted)return AB;
const ent=await eSeal(api,inv,act.doorPos,act.insidePos,!isDl?prep.doorItem:null,[act.doorPos,{x:act.doorPos.x,y:act.doorPos.y+1,z:act.doorPos.z}],pb,'cannot_enter_hut',true,SI,!isDl,uc);if(ent.aborted||ent.blockedByProtected||!ent.ok)return ent;
const vf=await gtV(api);if(api.aborted)return AB;if(!isCover(vf))return fail(SI);
const z1=act.zoneBounds,zoneBounds=z1?mkBounds([z1.min,z1.max,...pb.map((b)=>b.position)],z1.label||'temp_shelter_hut'):mkBounds([...blks,act.doorPos,act.doorPos?{x:act.doorPos.x,y:act.doorPos.y+1,z:act.doorPos.z}:null,act.insidePos,...pb.map((b)=>b.position)],'temp_shelter_hut');
return okOut({tier:'L3_enclosed_hut',status:'sheltered',shelterKind:isC?'compact_enclosed_hut':'enclosed_hut',position:ipos(act.center),doorPosition:act.doorPos,doorPlaced:ent.doorPlaced,torchesPlaced:tp,builtNewStructure:true,placedBlockCount:pb.length,placedBlocks:pb,...(zoneBounds?{zoneBounds}:{})});
}
export async function run(api,params){
const p=params&&typeof params==='object'?params:{},ab=()=>api.aborted;
const rad=clamp(Number(p.searchRadius??14)||14,4,24),slp=p.trySleep!==false,tor=p.placeTorches!==false,prefB=p.preferBurrow!==false,allowCov=p.allowExistingCover!==false&&p.forceBuild!==true;
if(ab())return abOut();
const hRes=isFn(api.sense.nearbyHostiles)?await api.sense.nearbyHostiles({maxDistance:10,includeCreepers:true}):null;if(ab())return abOut();
for(const h of(Array.isArray(hRes?.hostiles)?hRes.hostiles:[]))if(h?.isCreeper&&(!isNum(h.distance)||h.distance<=6))return{ok:false,outcome:'aborted',status:'creeper_nearby',reason:'creeper_nearby'};
const vt=await gtV(api);if(ab())return abOut();if(!vt?.position)return failOut(SPM);
const inv=await rInv(api);if(!inv)return abOut();
const uc=await cBU(api);if(uc===AB||ab())return abOut();
if(allowCov){
const bed=await fUt(api,'bed',Math.max(rad,48),{onlyUnoccupied:true});if(bed===AB||ab())return abOut();
if(bed?.found&&bed.position){
let mvB=await mvR(api,bed.position,2.2,14000);if(ab())return abOut();
if(!okR(mvB)&&uc.door?.found&&uc.door.open===false&&uc.door.interactable!==false&&isFn(api.actions.activateBlock)){
if(okR(await mvR(api,uc.door.position,2.5,10000))){const opD=await setDoor(api,uc.door.position,'open');if(opD.aborted)return abOut();if(opD.ok)mvB=await mvR(api,bed.position,2.2,14000);}
if(ab())return abOut();
}
if(okR(mvB)){
const vB=await gtV(api);if(ab())return abOut();let tp=0;
if(tor){const sp=await sSpot(api,bed.position,{maxRadius:2,avoidSelfRadius:0.5});if(sp===AB)return abOut();if(await pTorch(api,sp?.found&&sp.position?sp.position:bed.position,inv,false,true))tp+=1;if(ab())return abOut();}
const slept=slp?await tSlp(api,bed.position,vB):false;if(ab())return abOut();
if(slept||isCover(vB))return okOut({tier:'L1_existing_bed',status:slept?'sheltered_sleeping':'sheltered',position:ipos(bed.position),slept,torchesPlaced:tp,builtNewStructure:false,placedBlockCount:0,doorPlaced:false,...(bed.isFixedBase?{isFixedBase:true}:{})});
}
}
if(ab())return abOut();
}
let spot=allowCov&&isCover(vt)?cpos(vt.position):null;
if(!spot&&allowCov){
const sp=await sSpot(api,vt.position,{maxRadius:rad,avoidSelfRadius:0.5,...ES});if(sp===AB)return abOut();
if(sp?.found&&sp.position&&okR(await mv(api,sp.position,1.0,8000))){if(ab())return abOut();if(isCover(await gtV(api)))spot=cpos(sp.position);if(ab())return abOut();}
if(!spot&&uc.door?.found&&uc.door.open===false&&uc.door.interactable!==false&&isFn(api.actions.activateBlock)){
if(okR(await mvR(api,uc.door.position,2.5,14000))){const op=await setDoor(api,uc.door.position,'open');if(op.aborted)return abOut();if(op.ok){const sD=await sSpot(api,uc.door.position,{maxRadius:6,avoidSelfRadius:0,...ES});if(sD===AB)return abOut();if(sD?.found&&sD.position&&okR(await mv(api,sD.position,1.0,8000))){if(ab())return abOut();await setDoor(api,uc.door.position,'closed');if(ab())return abOut();if(isCover(await gtV(api)))spot=cpos(sD.position);}}}
}
if(!spot&&uc.bA){
const sW=await sSpot(api,uc.bA.position,{maxRadius:8,avoidSelfRadius:0,...ES});if(sW===AB)return abOut();
if(sW?.found&&sW.position&&okR(await mvR(api,sW.position,1.0,14000))){if(ab())return abOut();if(isCover(await gtV(api)))spot=cpos(sW.position);}
}
if(ab())return abOut();
}
const tryBed=async(vRef,orig,opts)=>{const b=await cPBed(api,inv,slp,vRef,orig,opts,uc);return b?.aborted||ab()?AB:b;};
if(spot){
let tp=0;if(tor&&(await pTorch(api,spot,inv,false,true)))tp+=1;if(ab())return abOut();
const vC=await gtV(api);if(ab())return abOut();let slept=false,bedItem=null,bedPosition=null,bedErr=null;
if(slp&&isNight(vC)&&(inv.bed||inv.wool)){const bOut=await tryBed(vC,spot,{around:spot,maxRadius:4,requireSheltered:true,requireLineOfSight:true});if(bOut?.aborted)return abOut();if(bOut?.ok)({slept,bedItem,bedPosition}=bOut);else bedErr=bOut?.reason||'place_bed_failed';}
let vE=bedErr||bedItem?await gtV(api):vC;if(ab())return abOut();
if(!slept&&!isCover(vE)){await mv(api,spot,1.0);if(ab())return abOut();vE=await gtV(api);if(ab())return abOut();}
if(!slept&&!isCover(vE))return failOut(bedErr||'not_sheltered');
return okOut({tier:bedItem?'L2_bed_in_shelter':'L1_existing_shelter',status:slept?'sheltered_sleeping':'sheltered',position:ipos(spot),torchesPlaced:tp,slept,builtNewStructure:false,placedBlockCount:0,doorPlaced:false,...(bedItem?{bedItem,bedPosition}:{})});
}
if(!p.forceBuild&&(inv.bed||inv.wool)&&(isNight(vt)||inv.totPot<13)){const bOut=await tryBed(vt,vt.position);if(bOut?.aborted)return abOut();if(bOut?.ok&&(bOut.slept||inv.totPot<13))return bedOut(bOut);}
const area=isFn(api.sense.inspectShelterArea)?await api.sense.inspectShelterArea({searchRadius:rad,allowStoneBurrow:inv.pick}):{playerStructureNearby:{blocked:false},burrow:{found:false},flatHut:{found:false}};if(ab())return abOut();
const{playerStructureNearby:psn,burrow:bw,flatHut:fh}=area;
if(psn?.blocked){if(psn.reason===ULT)return failOut(ULT,psn.position?{position:ipos(psn.position)}:{});if(!p.forceBuild&&(inv.bed||inv.wool)){const bOut=await tryBed(vt,vt.position);if(bOut?.aborted)return abOut();if(bOut?.ok)return bedOut(bOut);}return failOut(PSN,{structure:psn.structureName,...(psn.position?{position:ipos(psn.position)}:{}),detail:`附近存在他人建筑/人工结构 (${psn.structureName||'structure'})；若确认仍要执行，带 ignoreDanger: true 调用即可`});}
let bErr=null;
if(prefB&&bw?.found){for(const bc of[bw,...(Array.isArray(bw.alternatives)?bw.alternatives:[])]){const bInv=await rInv(api,inv);if(!bInv||ab())return abOut();const bRes=await rBurrow(api,bc,bInv,tor,slp,uc);if(bRes.aborted||ab())return abOut();if(bRes.blockedByProtected)return failOut(PPS,bRes.detail?{detail:bRes.detail}:{});if(bRes.ok)return bRes;bErr=bRes.reason;if(bErr===ISM&&!bInv.door&&bInv.totPot<2)break;}}
if(fh?.found){const cInv=await rInv(api,inv);if(!cInv||ab())return abOut();const hOut=await rHut(api,fh,cInv,tor,uc);if(hOut.aborted||ab())return abOut();if(hOut.ok)return hOut;if(hOut.blockedByProtected)return failOut(PPS,hOut.detail?{detail:hOut.detail}:{});return failOut(hOut.reason||NSS,hOut.missing?{missing:hOut.missing}:{});}
if(bw?.blockedByPlayerStructure||fh?.blockedByPlayerStructure){const blkPos=fh?.blockedStructurePos||bw?.blockedStructurePos;const blkName=fh?.blockedStructureName||bw?.blockedStructureName;return failOut(PSN,{structure:blkName,...(blkPos?{position:ipos(blkPos)}:{}),detail:`附近存在他人建筑/人工结构 (${blkName||'structure'})；若确认仍要执行，带 ignoreDanger: true 调用即可`});}
if(bw?.blockedReason===ULT||fh?.blockedReason===ULT){const uP=fh?.blockedStructurePos||bw?.blockedStructurePos;return failOut(ULT,uP?{position:ipos(uP)}:{});}
return failOut(bErr||NSS);
}
