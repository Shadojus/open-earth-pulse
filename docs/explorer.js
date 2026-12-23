(function(){
"use strict";
var KINDS=["earthquake","volcano","wildfire","severe-storm","flood","tsunami","weather-alert","sea-ice"];
var SEV={extreme:1,high:1};
var events=[],active=new Set(KINDS),minMag=0,selId=null;
var NS="http://www.w3.org/2000/svg";
function $(i){return document.getElementById(i)}
function el(t,a,txt){var e=document.createElementNS(NS,t);for(var k in a)e.setAttribute(k,a[k]);if(txt)e.textContent=txt;return e}
function h(t,cls,txt){var e=document.createElement(t);if(cls)e.className=cls;if(txt!=null)e.textContent=txt;return e}
function X(lng){return lng+180}function Y(lat){return 90-lat}
// crude continent outlines [lng,lat]
var LAND=[
[[-168,66],[-140,70],[-110,72],[-80,72],[-62,60],[-55,50],[-67,44],[-76,35],[-81,25],[-97,26],[-105,20],[-95,16],[-83,9],[-78,8],[-90,14],[-105,23],[-117,32],[-124,42],[-125,49],[-140,60],[-165,60]],
[[-80,9],[-60,10],[-35,-6],[-40,-22],[-58,-38],[-68,-55],[-75,-45],[-72,-18],[-81,-5]],
[[-10,36],[-9,43],[0,50],[8,55],[20,60],[30,70],[60,68],[100,76],[140,72],[180,68],[170,60],[142,50],[130,35],[122,30],[110,20],[105,10],[98,8],[90,22],[72,20],[58,24],[50,30],[35,35],[28,41],[15,38],[5,43]],
[[-17,21],[-6,36],[10,37],[32,31],[43,12],[51,11],[40,-15],[33,-27],[20,-35],[12,-17],[9,4],[-8,5],[-17,14]],
[[114,-22],[130,-12],[142,-11],[153,-27],[146,-39],[135,-34],[115,-34]],
[[-52,60],[-20,70],[-20,82],[-60,82],[-70,76]],
[[-180,-70],[180,-70],[180,-85],[-180,-85]]
];
function drawBase(){var g=$("base");
for(var x=0;x<=360;x+=30)g.appendChild(el("path",{d:"M"+x+" 0V180",class:"grid"}));
for(var y=0;y<=180;y+=30)g.appendChild(el("path",{d:"M0 "+y+"H360",class:"grid"}));
LAND.forEach(function(p){g.appendChild(el("path",{class:"land",d:"M"+p.map(function(c){return X(c[0])+" "+Y(c[1])}).join("L")+"Z"}))})}
function norm(r){return{eventId:String(r.eventId),kind:r.kind,title:String(r.title||""),severity:r.severity||"low",magnitude:typeof r.magnitude==="number"?r.magnitude:null,depthKm:r.depthKm,lat:r.lat==null?NaN:+r.lat,lng:r.lng==null?NaN:+r.lng,occurredAt:r.occurredAt,region:r.region||"",source:r.source||"",license:r.license||"",officialUrl:r.officialUrl||"",tsunamiFlag:!!r.tsunamiFlag}}
function safeUrl(u){return /^https:\/\//.test(u)?u:""}
function radius(e){var m=e.magnitude;return m==null?1.2:Math.max(1,m*0.9)}
function visible(){return events.filter(function(e){return active.has(e.kind)&&(e.magnitude==null||e.magnitude>=minMag)&&isFinite(e.lat)&&isFinite(e.lng)})}
function render(){var v=visible().sort(function(a,b){return(b.magnitude||0)-(a.magnitude||0)});
var g=$("rings");g.textContent="";
v.forEach(function(e){var c=el("g",{class:"ev "+(SEV[e.severity]?e.severity:"")+(e.eventId===selId?" sel":""),tabindex:0,role:"button","aria-label":e.title});
var r=radius(e);
c.appendChild(el("circle",{class:"ring",cx:X(e.lng),cy:Y(e.lat),r:r*1.6}));
c.appendChild(el("circle",{class:"core",cx:X(e.lng),cy:Y(e.lat),r:Math.max(.8,r/3)}));
var t=el("title",{},e.title);c.appendChild(t);
c.addEventListener("click",function(){select(e)});
c.addEventListener("keydown",function(k){if(k.key==="Enter")select(e)});
g.appendChild(c)});
var l=$("list");l.textContent="";
v.slice(0,200).forEach(function(e){var li=h("li");li.appendChild(h("span","",(e.magnitude!=null?"M"+e.magnitude.toFixed(1)+" ":"")+e.title));
li.appendChild(h("small","",e.kind+" · "+e.severity+" · "+(e.occurredAt||"")));li.addEventListener("click",function(){select(e)});l.appendChild(li)});
$("count").textContent=v.length+" of "+events.length+" events"}
function select(e){selId=e.eventId;var d=$("detail");d.textContent="";
d.appendChild(h("strong","",e.title));d.appendChild(h("div","",e.kind+" · "+e.severity+(e.tsunamiFlag?" · TSUNAMI FLAG":"")+(e.depthKm!=null?" · depth "+e.depthKm+" km":"")));
d.appendChild(h("div","",(e.region||"")+" · "+(e.source||"")+" · "+(e.license||"")));
var u=safeUrl(e.officialUrl);if(u){var a=h("a","","Official source");a.href=u;a.rel="noopener noreferrer";a.target="_blank";d.appendChild(a)}
render()}
function buildChips(){var c=$("chips");KINDS.forEach(function(k){var b=h("button","chip",k);b.type="button";b.setAttribute("aria-pressed","true");
b.addEventListener("click",function(){if(active.has(k)){active.delete(k);b.setAttribute("aria-pressed","false")}else{active.add(k);b.setAttribute("aria-pressed","true")}render()});c.appendChild(b)})}
function sevFromMag(m){return m>=7?"extreme":m>=6?"high":m>=4.5?"moderate":"low"}
function fromUsgs(j){return(j.features||[]).map(function(f){var p=f.properties||{},c=(f.geometry||{}).coordinates||[];
return norm({eventId:"usgs:"+f.id,kind:"earthquake",title:p.title||p.place||"Earthquake",severity:sevFromMag(p.mag),magnitude:p.mag,depthKm:c[2],lat:c[1],lng:c[0],occurredAt:new Date(p.time).toISOString(),region:p.place,source:"usgs-earthquakes",license:"Public Domain (USGS)",officialUrl:p.url,tsunamiFlag:p.tsunami===1})}).filter(function(e){return isFinite(e.lat)&&isFinite(e.lng)})}
var CAT={volcanoes:"volcano",wildfires:"wildfire",severeStorms:"severe-storm",floods:"flood",seaLakeIce:"sea-ice"};
function fromEonet(j){var out=[];(j.events||[]).forEach(function(ev){var cat=(ev.categories||[{}])[0].id,k=CAT[cat];if(!k)return;
var g=(ev.geometry||[]).slice(-1)[0];if(!g||g.type!=="Point")return;
out.push(norm({eventId:"eonet:"+ev.id,kind:k,title:ev.title,severity:"moderate",magnitude:null,lat:g.coordinates[1],lng:g.coordinates[0],occurredAt:g.date,region:"",source:"nasa-eonet",license:"Public Domain (NASA)",officialUrl:(ev.sources&&ev.sources[0]&&ev.sources[0].url)||ev.link}))});return out}
function merge(list){var m={};events.forEach(function(e){m[e.eventId]=e});list.forEach(function(e){m[e.eventId]=e});events=Object.keys(m).map(function(k){return m[k]})}
function fetchJ(u){var c=new AbortController(),t=setTimeout(function(){c.abort()},8000);
return fetch(u,{signal:c.signal}).then(function(r){clearTimeout(t);if(!r.ok)throw 0;return r.json()})}
function live(){var ok=false;
var a=fetchJ("https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_day.geojson").then(function(j){merge(fromUsgs(j));ok=true}).catch(function(){});
var b=fetchJ("https://eonet.gsfc.nasa.gov/api/v3/events?status=open&limit=50").then(function(j){merge(fromEonet(j));ok=true}).catch(function(){});
Promise.all([a,b]).then(function(){if(ok){var e=$("badge");e.textContent="LIVE";e.className="badge live";render()}})}
var SN=[
["CLI","git clone https://github.com/Shadojus/open-earth-pulse.git\ncd open-earth-pulse\nnode src/cli.mjs events"],
["curl","curl localhost:8787/v1/events"],
["MCP config","{\n  \"mcpServers\": {\n    \"earth-pulse\": {\n      \"command\": \"node\",\n      \"args\": [\"/path/to/open-earth-pulse/src/cli.mjs\", \"--mcp\"]\n    }\n  }\n}"],
["Python","pip install ./python"]];
function buildSnips(){var s=$("snips");SN.forEach(function(x){var d=h("div","snip"),b=h("button","","copy");b.type="button";
var hd=h("h3","",x[0]);hd.appendChild(b);var p=h("pre");p.appendChild(h("code","",x[1]));
b.addEventListener("click",function(){var done=function(){b.textContent="copied";setTimeout(function(){b.textContent="copy"},1200)};
if(navigator.clipboard)navigator.clipboard.writeText(x[1]).then(done,function(){});});
d.appendChild(hd);d.appendChild(p);s.appendChild(d)})}
function init(){drawBase();buildChips();buildSnips();
$("mag").addEventListener("input",function(){minMag=+this.value;$("magOut").textContent=minMag.toFixed(1);render()});
fetch("pulse-seed.json").then(function(r){return r.json()}).then(function(a){events=a.map(norm)}).catch(function(){events=[]}).then(function(){render();live()})}
init();
})();
