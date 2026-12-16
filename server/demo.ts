import type { Action } from '../src/definition.ts'
// Unversioned seeds with schema 1 string targets: they go through the same migrations as stored
// legacy tests.
export const examples: [string, { action: Action; target: string; value: string }[]][] = [
  [
    'Demo · Add a notebook to the basket',
    [
      { action: 'Click', target: 'Add to basket', value: '' },
      // One line in the basket list. Staging rejects the basket request, so it fails with
      // Expected 1 · Saw 0.
      { action: 'Check count', target: '#basket li', value: '1' },
    ],
  ],
  [
    'Demo · Search the stationery shop',
    [
      { action: 'Fill', target: 'Search products', value: 'Notebook' },
      { action: 'Click', target: 'Search', value: '' },
      { action: 'Check visible', target: 'Linen notebook', value: '' },
    ],
  ],
  ['Demo · Check the empty basket', [{ action: 'Check text', target: '#count', value: '0' }]],
]
export const demo = `<!doctype html><meta charset="utf-8"><title>Paper & Pine</title>
<style>*{box-sizing:border-box}body{background:#faf7f0;color:#224539;font:20px system-ui;margin:0}header,main,form{display:flex;align-items:center;justify-content:space-between;gap:14px}header{padding:24px 7%;border-bottom:1px solid #d9d6cf}main{margin:5% 8%;gap:8%}article{flex:1}h1{font:54px Georgia;margin:16px 0}b{font: bold 28px Georgia}button,input{font:inherit;border:0;border-radius:8px;padding:12px 18px}button{background:#224539;color:white}input{width:220px}section{width:46%;height:410px;background:#eddac0;display:grid;place-items:center;border-radius:16px}aside{background:repeating-linear-gradient(90deg,#be532f,#c25834 3px);border-left:10px solid #993c25;border-radius:6px 16px 16px 6px;width:210px;height:282px;transform:rotate(-12deg);box-shadow:4px 6px #fff5dd,10px 18px 25px #55372466;color:#ffe5ac;text-align:center;padding-top:56px;font:22px Georgia}small{letter-spacing:3px}#msg{color:#ae392a}ul{padding-left:20px;font-size:16px}</style>
<header><b>Paper & Pine</b><a href="checkout">Checkout</a><a href="studio">Gift studio</a><form><input aria-label="Search products" placeholder="Find stationery"><button>Search</button></form><span>Basket · <span id="count">0</span></span></header>
<main><section><aside>✳<br><br>FIELD NOTES</aside></section><article><small>STATIONERY / 01</small><h1>Linen notebook</h1><p>Rust · 120 lined pages</p><h2>£18.00</h2><button id="add">Add to basket</button><p id="msg"></p><ul id="basket" aria-label="Basket items"></ul></article></main>
<script>document.querySelector('form').onsubmit=e=>{e.preventDefault();document.querySelector('main').style.display='linen notebook'.includes(document.querySelector('input').value.toLowerCase())?'flex':'none'}
add.onclick=async()=>{const r=await fetch('/basket'+location.pathname,{method:'POST'});await r.text();if(r.ok){count.textContent=+count.textContent+1;basket.insertAdjacentHTML('beforeend','<li>Linen notebook · £18.00</li>')}else msg.textContent='Could not add item. Try again.'}</script>`
// The same shop after a redesign: the basket button has a new name and ID, so targets recorded on
// the original break and need repair.
export const changed = demo
  .replace('<button id="add">Add to basket</button>', '<button id="add-item">Add to bag</button>')
  .replace('add.onclick=', "document.getElementById('add-item').onclick=")

// Checkout page with the card form in a child frame, as payment providers embed theirs.
export const checkout = `<!doctype html><meta charset="utf-8"><title>Paper & Pine · Checkout</title>
<style>body{background:#faf7f0;color:#224539;font:20px system-ui;margin:0;padding:24px 7%}h1{font:44px Georgia}iframe{border:1px solid #d9d6cf;border-radius:12px;width:520px;height:300px;background:white}</style>
<h1>Checkout</h1><p>Linen notebook · £18.00</p>
<iframe name="payment" title="Card payment" src="payment"></iframe>`
// The card form inside the checkout frame. The card number is a sensitive field.
export const payment = `<!doctype html><meta charset="utf-8"><title>Card payment</title>
<style>body{font:18px system-ui;color:#224539;margin:20px}label{display:block;margin:0 0 12px}input{font:inherit;padding:8px;width:100%;box-sizing:border-box}button{font:inherit;border:0;border-radius:8px;padding:10px 18px;background:#224539;color:white}</style>
<form><label>Name on card<input id="holder"></label><label>Card number<input id="card" autocomplete="cc-number"></label><button>Pay £18.00</button></form><p id="paid" role="status"></p>
<script>document.querySelector('form').onsubmit=e=>{e.preventDefault();paid.textContent=card.value.replace(/\\s/g,'').length>=12?'Paid · thank you, '+holder.value:'Enter a card number'}</script>`
// The changed checkout renamed its payment frame, so steps recorded inside it no longer find it.
export const changedCheckout = checkout.replace(
  '<iframe name="payment" title="Card payment" src="payment">',
  '<iframe name="card-form" title="Card form" src="card">',
)

// Gift studio: a Help menu that opens on hover (CSS), a tooltip shown from script on hover, a
// card design upload and a gift box to drag items into (HTML5 drag and drop).
export const studio = `<!doctype html><meta charset="utf-8"><title>Paper & Pine · Gift studio</title>
<style>*{box-sizing:border-box}body{background:#faf7f0;color:#224539;font:18px system-ui;margin:0}header{display:flex;align-items:center;gap:24px;padding:20px 7%;border-bottom:1px solid #d9d6cf}header a{color:#224539}b{font:bold 26px Georgia}button{font:inherit;border:0;border-radius:8px;padding:10px 16px;background:#224539;color:white}.help{position:relative;margin-left:auto}.menu{display:none;position:absolute;top:100%;right:0;background:white;border:1px solid #d9d6cf;border-radius:10px;padding:6px;min-width:180px;box-shadow:0 8px 20px #0002;z-index:2}.help:hover .menu{display:block}.menu a{display:block;padding:8px 10px;text-decoration:none;border-radius:6px}.menu a:hover{background:#eddac0}#answer{margin:12px 7% 0;min-height:1.4em}h1{font:40px Georgia;margin:12px 7% 0}main{display:grid;grid-template-columns:1fr 1fr;gap:28px;margin:24px 7%}section{background:white;border:1px solid #d9d6cf;border-radius:14px;padding:20px}h2{font:24px Georgia;margin:0 0 12px}.shelf{display:flex;gap:10px;list-style:none;padding:0;min-height:44px}.shelf li,#packed li{background:#eddac0;border-radius:8px;padding:10px 14px;cursor:grab;list-style:none}#box{margin-top:8px;border:2px dashed #b9a98f;border-radius:12px;min-height:110px;padding:14px}#box.over{background:#f3ead9}#packed{display:flex;gap:10px;padding:0;margin:10px 0 0}.wrap{position:relative;display:inline-block;margin-top:16px}[role=tooltip]{position:absolute;left:0;top:110%;background:#224539;color:white;border-radius:8px;padding:6px 10px;font-size:15px;white-space:nowrap}</style>
<header><b>Paper & Pine</b><a href=".">Shop</a><div class="help"><button aria-haspopup="true">Help</button><div class="menu"><a href="#delivery" data-topic="Delivery is free on orders over £30.">Delivery</a><a href="#returns" data-topic="Return unused items within 30 days.">Returns</a></div></div></header>
<p id="answer" role="status"></p>
<h1>Gift studio</h1>
<main><section><h2>Your card design</h2><label>Card design <input type="file" id="design"></label><p id="received" role="status"></p></section>
<section><h2>Pack a gift box</h2><ul class="shelf" aria-label="Shelf"><li draggable="true">Linen notebook</li><li draggable="true">Brass pen</li></ul><div id="box" role="region" aria-label="Gift box">Drop items here<ul id="packed" aria-label="Packed items"></ul></div><span class="wrap"><button id="wrapping">Gift wrap</button></span></section></main>
<script>document.querySelectorAll('.menu a').forEach(a=>a.onclick=e=>{e.preventDefault();answer.textContent=a.dataset.topic})
design.onchange=()=>{const f=design.files[0];received.textContent=f?'Received '+f.name+' · '+f.size+' bytes':''}
let dragging
document.querySelectorAll('.shelf li').forEach(li=>li.ondragstart=e=>{dragging=li;e.dataTransfer.setData('text/plain',li.textContent)})
box.ondragover=e=>{e.preventDefault();box.classList.add('over')}
box.ondragleave=()=>box.classList.remove('over')
box.ondrop=e=>{e.preventDefault();box.classList.remove('over');if(dragging)packed.append(dragging);dragging=undefined}
wrapping.onmouseenter=()=>{if(!document.getElementById('tip'))wrapping.insertAdjacentHTML('afterend','<span id="tip" role="tooltip">Wrapped in recycled kraft paper</span>')}
wrapping.onmouseleave=()=>document.getElementById('tip')?.remove()</script>`
// The changed studio renamed its gift box, so drags recorded onto it no longer find it.
export const changedStudio = studio.replace('aria-label="Gift box"', 'aria-label="Gift bag"')
