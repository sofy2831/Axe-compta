(()=>{
function start(){try{
const p=new URLSearchParams(location.search), key='axecompta_marketing_device';
const read=(store,k)=>{try{return window[store].getItem(k)}catch(e){return null}};
const write=(store,k,v)=>{try{window[store].setItem(k,v)}catch(e){}};
const remove=(store,k)=>{try{window[store].removeItem(k)}catch(e){}};
let deviceId=read('localStorage',key);const activation=p.get('internalDevice');
if(activation && /^[a-zA-Z0-9_-]{20,100}$/.test(activation)) {deviceId=activation;write('localStorage',key,deviceId);p.delete('internalDevice');history.replaceState(null,'',location.pathname+(p.toString()?'?'+p:'')+location.hash);}
if(!deviceId){deviceId='dev_'+Array.from(crypto.getRandomValues(new Uint8Array(20)),b=>b.toString(16).padStart(2,'0')).join('');write('localStorage',key,deviceId);}
let host='';try{host=new URL(document.referrer).hostname;}catch(e){}
let old={};try{old=JSON.parse(read('sessionStorage','axecompta_attribution')||'{}');if(!old.source){const saved=JSON.parse(read('localStorage','axecompta_attribution_30d')||'{}');if(saved.expires>Date.now())old=saved;else remove('localStorage','axecompta_attribution_30d');}}catch(e){}
const normalize=s=>/^(chatgpt(?:\.com)?|chat\.openai\.com|openai)$/.test(String(s).toLowerCase())?'chatgpt':String(s).toLowerCase();
const inferred=/(^|\.)chatgpt\.com$|^chat\.openai\.com$/.test(host)?'chatgpt':/(^|\.)instagram\.com$/.test(host)?'instagram':/(^|\.)google\.[a-z.]+$/.test(host)?'google':host&&host!==location.hostname?'referral':'';
const source=normalize(p.get('src')||p.get('utm_source')||inferred||old.source||'direct');
const campaign=p.get('camp')||p.get('utm_campaign')||((p.get('src')||p.get('utm_source')||inferred)?source:old.campaign)||source;
const attribution={source,campaign,deviceId};if(p.get('src')||p.get('utm_source')||inferred||!old.source)write('localStorage','axecompta_attribution_30d',JSON.stringify({source,campaign,expires:Date.now()+30*86400000}));write('sessionStorage','axecompta_attribution',JSON.stringify(attribution));
window.axeMarketing={attribution,send:async(event,token)=>{try{const r=await fetch('https://europe-west9-axe-compta.cloudfunctions.net/marketingTrack',{method:'POST',headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:JSON.stringify({event,...attribution}),keepalive:true});if(!r.ok)console.warn('Marketing HTTP',r.status,event);return r.ok;}catch(e){return false;}}};
const page=location.pathname.split('/').pop();const event=page==='demo.html'?'demo_view':page==='connexion.html'?null:'landing_view';
if(event){const k='axecompta_visit_'+event+'_'+source+'_'+campaign;if(!read('sessionStorage',k)){write('sessionStorage',k,'1');window.axeMarketing.send(event).then(ok=>{if(!ok)remove('sessionStorage',k);});}}
document.addEventListener('click',e=>{if(!window.axeMarketing)return;const a=e.target.closest('a,button');if(!a)return;const h=a.getAttribute('href')||'';if(a.id==='demoBtn'||h==='#demo')window.axeMarketing.send('test_click');else if(h.includes('connexion.html'))window.axeMarketing.send('login_click');else if(h==='#tarifs')window.axeMarketing.send('tariff_click');});
}catch(e){console.warn('Marketing indisponible',e);}}
function init(){
const key='axecompta_marketing_consent';
const get=()=>{try{return localStorage.getItem(key)}catch(e){return null}};
const set=v=>{try{localStorage.setItem(key,v)}catch(e){}};
const clear=()=>{try{localStorage.removeItem('axecompta_attribution_30d');sessionStorage.removeItem('axecompta_attribution');Object.keys(sessionStorage).filter(k=>k.startsWith('axecompta_visit_')).forEach(k=>sessionStorage.removeItem(k));}catch(e){}};
let active=false;const enable=()=>{if(!active){active=true;start();}};
const settings=document.createElement('button');settings.type='button';settings.textContent='Préférences statistiques';settings.style.cssText='position:fixed;bottom:8px;left:8px;z-index:9998;font:12px system-ui;padding:6px 10px;background:#fff;color:#172033;border:1px solid #aaa;border-radius:6px';document.body.append(settings);
function ask(){if(document.getElementById('axe-stats-consent'))return;const box=document.createElement('section');box.id='axe-stats-consent';box.setAttribute('aria-label','Préférences statistiques');box.style.cssText='position:fixed;bottom:44px;left:12px;right:12px;max-width:560px;z-index:9999;background:#fff;color:#172033;border:1px solid #aaa;border-radius:12px;padding:16px;box-shadow:0 4px 20px #0003;font:14px system-ui';const text=document.createElement('p');text.textContent='Autorises-tu la mesure de fréquentation et de provenance commerciale ? La provenance est conservée 30 jours maximum. Le refus ne bloque aucune fonctionnalité.';box.append(text);for(const [label,value] of [['Accepter','yes'],['Refuser','no']]){const b=document.createElement('button');b.type='button';b.textContent=label;b.style.cssText='padding:8px 14px;margin:4px;border:1px solid #64748b;border-radius:6px;background:#fff;color:#172033;cursor:pointer';b.onclick=()=>{set(value);box.remove();if(value==='yes')enable();else{clear();if(active){window.axeMarketing=null;location.reload();}}};box.append(b);}document.body.append(box);}
settings.onclick=ask;if(get()==='yes')enable();else if(get()!=='no')ask();
}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init,{once:true});else init();
})();