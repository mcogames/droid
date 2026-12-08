/* Droid Tycoon v29.7 — navegação suave: posição por aba, barras que recolhem, voltar ao topo e atalhos. */
(()=>{'use strict';
const app=document.getElementById('app');if(!app)return;
const body=document.body,mq=q=>matchMedia(q).matches,mobile=()=>mq('(max-width:900px)');
const items=[...document.querySelectorAll('#side-nav .nav-item')];
items.forEach((b,i)=>{const t=b.textContent.trim();b.title=i<7?`${t} (Alt+${i+1})`:t;});
const top=document.createElement('button');top.type='button';top.className='ux-top';top.textContent='↑';top.setAttribute('aria-label','Voltar ao topo');
top.onclick=()=>scrollTo({top:0,behavior:mq('(prefers-reduced-motion: reduce)')?'auto':'smooth'});body.append(top);
const pos=new Map();let tab='',lastY=scrollY,busy=false;
const curTab=()=>app.querySelector('.app-sticky-header')?.dataset.stickyTab||document.querySelector('#side-nav .nav-item.active')?.dataset.tab||'';
function onScroll(){busy=false;const y=scrollY,d=y-lastY;if(tab)pos.set(tab,y);
 if(!mobile()||y<80||d<-6)body.classList.remove('ux-hide-bars');else if(d>8)body.classList.add('ux-hide-bars');
 top.classList.toggle('show',y>700);lastY=y;}
addEventListener('scroll',()=>{if(!busy){busy=true;requestAnimationFrame(onScroll);}},{passive:true});
function sync(){const t=curTab();
 document.querySelectorAll('[data-tab]').forEach(b=>{if(b.classList.contains('active'))b.setAttribute('aria-current','page');else b.removeAttribute('aria-current');});
 if(!t||t===tab)return;const first=!tab;tab=t;if(first)return;
 scrollTo({top:pos.get(t)||0,behavior:'instant'});lastY=scrollY;body.classList.remove('ux-hide-bars');
 if(!mq('(prefers-reduced-motion: reduce)'))app.animate([{opacity:0,transform:'translateY(6px)'},{opacity:1,transform:'none'}],{duration:180,easing:'cubic-bezier(.2,.7,.2,1)'});}
new MutationObserver(sync).observe(app,{childList:true});sync();
addEventListener('keydown',e=>{if(!e.altKey||e.ctrlKey||e.metaKey)return;const m=/^Digit([1-7])$/.exec(e.code);if(!m)return;e.preventDefault();items[m[1]-1]?.click();});
})();
