/** Click / Enter lightbox for [data-zoom] figures and generated diagrams (inline, no network). */
export const LIGHTBOX_JS = `(()=>{let o=null,from=null,c=null,r0=null,x=0,y=0,s=1,max=8,drag=null,dragged=false,label=null;
const close=()=>{if(!o)return;removeEventListener('resize',onResize);o.remove();o=c=null;from&&from.focus&&from.focus({preventScroll:true});from=null};
const place=(nx,ny,ns)=>{s=Math.min(Math.max(ns,1),max);const w=r0.width*s,h=r0.height*s,vw=o.clientWidth,vh=o.clientHeight;
x=w<=vw?(vw-w)/2-r0.left:Math.min(-r0.left,Math.max(vw-w-r0.left,nx));y=h<=vh?(vh-h)/2-r0.top:Math.min(-r0.top,Math.max(vh-h-r0.top,ny));
c.style.transform='translate('+x+'px, '+y+'px) scale('+s+')';label.textContent=Math.round(s*100)+'%';o.classList.toggle('zoomed',s>1)};
const zoomAt=(ns,cx,cy)=>{const px=(cx-r0.left-x)/s,py=(cy-r0.top-y)/s,n=Math.min(Math.max(ns,1),max);place(cx-r0.left-px*n,cy-r0.top-py*n,n)};
const measure=()=>{c.style.transform='';r0=c.getBoundingClientRect();const p=c.tagName==='IMG'?c:[...c.querySelectorAll('img')].find(i=>getComputedStyle(i).display!=='none');
const nw=p&&p.naturalWidth;max=Math.max(8,nw&&r0.width?4*nw/r0.width:0)};
const fit=()=>{if(!c)return;measure();place(0,0,1)};
const onResize=()=>{if(!c)return;const k=s,kx=x,ky=y;measure();place(kx,ky,k)};
const dedupSvg=el=>{if(el.tagName.toLowerCase()!=='svg')return;const ids=new Map();
const nodes=[el,...el.querySelectorAll('*')];for(const n of nodes){const id=n.getAttribute('id');if(id){ids.set(id,id+'-lb');n.setAttribute('id',id+'-lb')}}
const refs=v=>v.replace(/url\\(\\s*(['"]?)#([^'")\\s]+)\\1\\s*\\)/g,(m,_q,id)=>ids.has(id)?'url(#'+ids.get(id)+')':m);
for(const n of nodes){for(const a of ['marker-end','marker-mid','marker-start','clip-path','mask','fill','stroke','style','href','xlink:href']){
const v=n.getAttribute(a);if(!v)continue;const next=v[0]==='#'&&ids.has(v.slice(1))?'#'+ids.get(v.slice(1)):refs(v);if(next!==v)n.setAttribute(a,next)}
if(n.tagName.toLowerCase()==='style')n.textContent=refs(n.textContent.replace(/#([\\w-]+)(?=[^{}]*\\{)/g,(m,id)=>ids.has(id)?'#'+ids.get(id):m))}};
const open=el=>{close();from=el;o=document.createElement('div');o.className='lb';o.setAttribute('role','dialog');o.setAttribute('aria-modal','true');o.tabIndex=-1;
const svg=el.hasAttribute('data-chart-kind')&&[...el.querySelectorAll(':scope > svg')].find(n=>getComputedStyle(n).display!=='none');
c=(svg||el).cloneNode(true);['data-zoom','tabindex','role','style','width','height'].forEach(a=>c.removeAttribute(a));dedupSvg(c);c.classList.add('lb-fig');c.setAttribute('role','img');c.setAttribute('draggable','false');
if(c.tagName==='IMG'&&!c.alt)c.alt='';const bar=document.createElement('div');bar.className='lb-bar';label=document.createElement('output');label.setAttribute('aria-live','polite');
const x_=document.createElement('button');x_.type='button';x_.className='lb-x';x_.textContent='✕';x_.setAttribute('aria-label','Close');bar.append(label,x_);
o.append(c,bar);document.body.appendChild(o);s=1;x=y=0;fit();addEventListener('resize',onResize);
if(c.tagName==='IMG'&&!c.complete)c.addEventListener('load',()=>fit(),{once:true});
o.addEventListener('click',e=>{e.stopPropagation();if(dragged){dragged=false;return}if(e.target.closest('.lb-x'))return close();if(e.target.closest('.lb-bar'))return;
if(c&&c.contains(e.target)){if(s>1)place(0,0,1);else zoomAt(2,e.clientX,e.clientY);return}close()});
o.addEventListener('wheel',e=>{e.preventDefault();const line=e.deltaMode===1?16:e.deltaMode===2?o.clientHeight:1,dx=e.deltaX*line,dy=e.deltaY*line;
if(!e.ctrlKey&&!e.metaKey&&Math.abs(dx)>Math.abs(dy))return place(x-dx,y-dy,s);zoomAt(s*Math.exp(-dy*(e.ctrlKey?0.01:0.002)),e.clientX,e.clientY)},{passive:false});
o.addEventListener('pointerdown',e=>{if(e.button!==0||e.target.closest('.lb-bar'))return;drag={id:e.pointerId,sx:e.clientX,sy:e.clientY,fx:x,fy:y,moved:false};dragged=false});
o.addEventListener('pointermove',e=>{if(!drag||e.pointerId!==drag.id)return;const dx=e.clientX-drag.sx,dy=e.clientY-drag.sy;if(!drag.moved&&Math.hypot(dx,dy)<4)return;
if(!drag.moved){drag.moved=true;o.classList.add('dragging');try{o.setPointerCapture(drag.id)}catch(_){}}e.preventDefault();place(drag.fx+dx,drag.fy+dy,s)});
const up=e=>{if(!drag||e.pointerId!==drag.id)return;dragged=drag.moved;try{o.releasePointerCapture(drag.id)}catch(_){}drag=null;o.classList.remove('dragging')};
o.addEventListener('pointerup',up);o.addEventListener('pointercancel',up);o.focus({preventScroll:true})};
document.addEventListener('click',e=>{const t=e.target.closest&&e.target.closest('[data-zoom]');if(t&&!o){e.preventDefault();open(t)}});
addEventListener('keydown',e=>{if(o){e.stopPropagation();const k=e.key;if(k==='Escape'||((k==='Enter'||k===' ')&&!(e.target.closest&&e.target.closest('.lb-x')))){e.preventDefault();close()}
else if(!e.altKey&&!e.ctrlKey&&(k==='0'||k==='='||k==='+'||k==='-')){e.preventDefault();if(k==='0')place(0,0,1);else zoomAt(s*(k==='-'?1/1.25:1.25),o.clientWidth/2,o.clientHeight/2)}return}
const t=document.activeElement;if((e.key==='Enter'||e.key===' ')&&t&&t.matches&&t.matches('[data-zoom]')){e.preventDefault();e.stopPropagation();open(t)}},true);})();`;
