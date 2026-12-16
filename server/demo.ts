import type { Action } from '../src/definition.ts'
// Unversioned seeds with schema 1 string targets: they go through the same migrations as stored
// legacy tests.
export const examples: [string, { action: Action; target: string; value: string }[]][] = [
  [
    'Add a notebook to the basket',
    [
      { action: 'Click', target: 'Add to basket', value: '' },
      // One line in the basket list. Staging rejects the basket request, so it fails with
      // Expected 1 · Saw 0.
      { action: 'Check count', target: '#basket li', value: '1' },
    ],
  ],
  [
    'Search the stationery shop',
    [
      { action: 'Fill', target: 'Search products', value: 'Notebook' },
      { action: 'Click', target: 'Search', value: '' },
      { action: 'Check visible', target: 'Linen notebook', value: '' },
    ],
  ],
  ['Check the empty basket', [{ action: 'Check text', target: '#count', value: '0' }]],
]
export const demo = `<!doctype html><meta charset="utf-8"><title>Paper & Pine</title>
<style>*{box-sizing:border-box}body{background:#faf7f0;color:#224539;font:20px system-ui;margin:0}header,main,form{display:flex;align-items:center;justify-content:space-between;gap:14px}header{padding:24px 7%;border-bottom:1px solid #d9d6cf}main{margin:5% 8%;gap:8%}article{flex:1}h1{font:54px Georgia;margin:16px 0}b{font: bold 28px Georgia}button,input{font:inherit;border:0;border-radius:8px;padding:12px 18px}button{background:#224539;color:white}input{width:220px}section{width:46%;height:410px;background:#eddac0;display:grid;place-items:center;border-radius:16px}aside{background:repeating-linear-gradient(90deg,#be532f,#c25834 3px);border-left:10px solid #993c25;border-radius:6px 16px 16px 6px;width:210px;height:282px;transform:rotate(-12deg);box-shadow:4px 6px #fff5dd,10px 18px 25px #55372466;color:#ffe5ac;text-align:center;padding-top:56px;font:22px Georgia}small{letter-spacing:3px}#msg{color:#ae392a}ul{padding-left:20px;font-size:16px}</style>
<header><b>Paper & Pine</b><a href="checkout">Checkout</a><form><input aria-label="Search products" placeholder="Find stationery"><button>Search</button></form><span>Basket · <span id="count">0</span></span></header>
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
