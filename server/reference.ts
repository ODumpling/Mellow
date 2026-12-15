// Reference journey for the capture-cost benchmark (PLAN.md §4): a four-page shop with assets,
// per-action fetches and polling. /reference/staging/ rejects the order; /reference/fixed/ accepts it.
import type { FastifyInstance } from 'fastify'
import { isPageAction, legacyTarget, type Step } from '../src/definition.ts'

let n = 0
// Plain targets keep their original meaning (label, exact text or button name) for comparable runs.
const step = (action: Step['action'], target: string, value = ''): Step =>
  ({
    id: 'ref-' + ++n,
    action,
    target: isPageAction(action) ? target : legacyTarget(target),
    value,
  }) as Step
export const journey: Step[] = [
  step('Open', '.'),
  step('Check visible', 'Featured'),
  step('Fill', 'Search products', 'pen'),
  step('Press', 'Search products', 'Enter'),
  step('Check URL', 'catalog'),
  step('Check visible', 'Fountain pen'),
  step('Click', 'Pens'),
  step('Check text', '#results', 'Fountain pen'),
  step('Click', 'Fountain pen'),
  step('Check URL', 'product'),
  step('Check text', 'css=h1', 'Fountain pen'),
  step('Click', 'Blue'),
  step('Check text', '#stock', 'In stock'),
  step('Click', 'Add to basket'),
  step('Check text', '#count', '1'),
  step('Click', 'Gift wrap'),
  step('Click', 'Add to basket'),
  step('Check text', '#count', '2'),
  step('Click', 'Basket'),
  step('Check URL', 'basket'),
  step('Check visible', 'Fountain pen'),
  step('Fill', 'Promo code', 'MELLOW10'),
  step('Click', 'Apply'),
  step('Check text', '#total', '£40.50'),
  step('Click', 'Checkout'),
  step('Fill', 'Name', 'Ada Tester'),
  step('Fill', 'Postcode', 'AB1 2CD'),
  step('Click', 'Place order'),
  step('Check text', '#status', 'Order confirmed'),
  step('Check visible', 'Thank you'),
]

const names = [
  'Fountain pen',
  'Rollerball pen',
  'Brush pen',
  'Dot grid pad',
  'Linen notebook',
  'Kraft envelopes',
  'Blue-black ink',
  'Sepia ink',
  'Blotting paper',
  'Brass clip',
  'Desk tray',
  'Pencil set',
  'Eraser block',
  'Washi tape',
  'Postcards',
  'Wax seal',
]
const hues = [12, 38, 150, 200, 225, 260, 300, 340]
function svg(name: string) {
  let h = 0
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0
  const a = hues[h % 8],
    b = hues[(h >> 3) % 8]
  return `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="180" viewBox="0 0 240 180"><rect width="240" height="180" fill="hsl(${a} 45% 86%)"/><circle cx="${60 + (h % 120)}" cy="90" r="${30 + (h % 25)}" fill="hsl(${b} 50% 45%)"/><rect x="${20 + (h % 60)}" y="${110 + (h % 30)}" width="140" height="18" rx="9" fill="hsl(${a} 40% 30%)" transform="rotate(${(h % 30) - 15} 120 120)"/></svg>`
}
const css = `*{box-sizing:border-box}body{margin:0;font:16px system-ui;background:#fbf8f2;color:#21362f}header{display:flex;gap:18px;align-items:center;padding:14px 5%;border-bottom:1px solid #ddd6c8;background:#fff}header b{font:bold 24px Georgia;margin-right:auto}a{color:#21362f}button,input{font:inherit;border:1px solid #c9c2b4;border-radius:7px;padding:8px 12px;background:#fff}button{background:#21362f;color:#fff;cursor:pointer}main{padding:20px 5%}h1{font:38px Georgia;margin:6px 0 14px}.grid{display:grid;grid-template-columns:repeat(6,1fr);gap:12px}.grid figure{margin:0;background:#fff;border-radius:10px;padding:8px;box-shadow:0 1px 3px #0002}.grid img{width:100%;display:block;border-radius:6px}figcaption{font-size:13px;margin-top:6px}.row{display:flex;gap:10px;align-items:center;margin:10px 0}#suggest{position:absolute;background:#fff;list-style:none;margin:0;padding:4px 10px;top:56px;right:20%;box-shadow:0 2px 8px #0003}.panel{background:#fff;border-radius:12px;padding:18px;max-width:560px;box-shadow:0 1px 4px #0002}#status{color:#a3362a;min-height:22px}`

const vendor = `/* vendor runtime stub */window.vendor={version:'1.0.0',ready:Date.now()};`
const analytics = `window.track=(event)=>{fetch('api/track',{method:'POST',keepalive:true,body:JSON.stringify({event,page:location.pathname})});fetch('api/rum',{method:'POST',keepalive:true,body:'{}'})};track('view');setInterval(()=>fetch('api/notifications'),800)`
const app = `const $=(s)=>document.querySelector(s),get=(p)=>fetch('api/'+p).then((r)=>r.json()),post=(p,b)=>fetch('api/'+p,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b||{})})
const basket=()=>JSON.parse(sessionStorage.basket||'[]'),showCount=()=>{$('#count').textContent=basket().length}
showCount();get('config');get('flags');get('session');get('experiments');get('cart-summary')
const x=new XMLHttpRequest();x.open('GET','api/token');x.send()
$('#search').onsubmit=(e)=>{e.preventDefault();track('search');location.href='catalog'}
$('#q').oninput=async()=>{const r=await get('suggest');$('#suggest').innerHTML=r.items.map((i)=>'<li>'+i+'</li>').join('')}
const grid=(items)=>items.map((n,i)=>'<figure><img alt="" src="img/'+i+'.svg"><figcaption>'+(n==='Fountain pen'?'<a href="product">'+n+'</a>':n)+'</figcaption></figure>').join('')
const page={
home:async()=>{get('banners');const r=await get('featured');$('#featured').innerHTML=r.items.map((n,i)=>'<figure><img alt="" src="img/f'+i+'.svg"><figcaption>'+n+'</figcaption></figure>').join('')},
catalog:async()=>{get('facets');get('sort-options');const r=await get('products');$('#results').innerHTML=grid(r.items)
for(const b of document.querySelectorAll('[data-filter]'))b.onclick=async()=>{track('filter');const r=await get('products');$('#results').innerHTML=grid(r.items.filter((n)=>n.endsWith(b.dataset.filter)))}},
product:async()=>{get('product');get('reviews');get('recommendations')
for(const b of document.querySelectorAll('[data-colour]'))b.onclick=async()=>{track('colour');const [s,p]=await Promise.all([get('stock'),get('price')]);$('#stock').textContent=s.label+' · '+p.label}
$('#add').onclick=async()=>{track('add');const r=await post('basket',{item:'Fountain pen'});if(!r.ok)return;sessionStorage.basket=JSON.stringify([...basket(),'Fountain pen']);await get('basket');showCount();get('recommendations')}
$('#wrap').onclick=async()=>{track('wrap');await post('options',{wrap:true});$('#wrap').setAttribute('aria-pressed','true')}},
basket:async()=>{get('shipping');get('upsell');await get('basket');const n=basket().length;$('#lines').innerHTML=n?'<div class="row"><span>Fountain pen</span><span>× '+n+'</span></div>':'Empty';$('#total').textContent='£'+(n*22.5).toFixed(2)
$('#promo').oninput=()=>get('promo-check')
$('#apply').onclick=async()=>{track('promo');const r=await(await post('promo',{code:$('#promo').value})).json();await get('basket');$('#total').textContent='£'+(n*22.5*(1-r.discount)).toFixed(2)}},
checkout:async()=>{get('basket');get('addresses');get('payment-methods');get('delivery-slots')
$('#name').oninput=()=>track('name')
$('#postcode').oninput=()=>{track('postcode');get('address-lookup')}
$('#place').onclick=async()=>{track('order');const r=await post('order',{});if(r.ok){$('#status').textContent='Order confirmed';$('#thanks').hidden=false}else $('#status').textContent='Payment service unavailable. Try again.'}}}
page[document.body.dataset.page]()`

function html(name: string, body: string) {
  return `<!doctype html><meta charset="utf-8"><title>Inkwell · ${name}</title><link rel="icon" href="img/icon.svg"><link rel="stylesheet" href="assets/app.css"><script src="assets/vendor.js"></script><script src="assets/analytics.js"></script><link rel="stylesheet" href="assets/fonts.css"><script defer src="assets/icons.js"></script><script defer src="assets/app.js"></script>
<body data-page="${name}"><header><img alt="" src="img/logo.svg" width="28" height="28"><b>Inkwell</b><a href=".">Home</a><a href="catalog">Catalog</a><form id="search"><input id="q" aria-label="Search products" placeholder="Search"> <button>Search</button></form><ul id="suggest"></ul><a href="basket" aria-label="Basket">Basket <span id="count">0</span></a></header>
<main>${body}</main><footer class="row">${['visa', 'mastercard', 'paypal', 'klarna']
    .map((n) => `<img alt="" src="img/${n}.svg" width="48">`)
    .join('')}</footer>`
}
const strip = (title: string, prefix: string, items: string[]) =>
  `<h2>${title}</h2><div class="grid">${items
    .map(
      (n, i) =>
        `<figure><img alt="" src="img/${prefix}${i}.svg"><figcaption>${n}</figcaption></figure>`,
    )
    .join('')}</div>`
const pages: Record<string, string> = {
  home: html(
    'home',
    `<h1>Featured</h1><div id="featured" class="grid"></div><h2>New in</h2><div class="grid">${names
      .slice(4, 10)
      .map(
        (n, i) => `<figure><img alt="" src="img/n${i}.svg"><figcaption>${n}</figcaption></figure>`,
      )
      .join('')}</div>${strip('Bestsellers', 'b', names.slice(10, 16))}`,
  ),
  catalog: html(
    'catalog',
    `<h1>Catalog</h1><div class="row"><button data-filter="pen">Pens</button><button data-filter="ink">Ink</button><button data-filter="pad">Paper</button></div><div id="results" class="grid"></div>`,
  ),
  product: html(
    'product',
    `<div class="row" style="align-items:flex-start;gap:30px"><div><img alt="" src="img/hero.svg" width="420"><div class="row">${[0, 1, 2, 3].map((i) => `<img alt="" src="img/t${i}.svg" width="96">`).join('')}</div></div><div class="panel"><h1>Fountain pen</h1><p>Steel nib · converter included</p><div class="row"><button data-colour>Blue</button><button data-colour>Black</button><button data-colour>Green</button></div><p id="stock">Choose a colour</p><div class="row"><button id="add">Add to basket</button><button id="wrap" aria-pressed="false">Gift wrap</button></div></div></div><h2>You may also like</h2><div class="grid">${names
      .slice(10, 16)
      .map(
        (n, i) => `<figure><img alt="" src="img/r${i}.svg"><figcaption>${n}</figcaption></figure>`,
      )
      .join('')}</div>`,
  ),
  basket: html(
    'basket',
    `<h1>Your basket</h1><div class="panel"><div id="lines"></div><div class="row"><input id="promo" aria-label="Promo code"><button id="apply">Apply</button></div><p>Total <strong id="total"></strong></p><a href="checkout">Checkout</a></div>${strip('Recently viewed', 'v', names.slice(4, 10))}`,
  ),
  checkout: html(
    'checkout',
    `<h1>Delivery</h1><div class="panel"><div class="row"><input id="name" aria-label="Name"><input id="postcode" aria-label="Postcode"></div><button id="place">Place order</button><p id="status"></p><h2 id="thanks" hidden>Thank you</h2></div>`,
  ),
}
const assets: Record<string, [string, string]> = {
  'app.css': ['text/css', css],
  'vendor.js': ['text/javascript', vendor],
  'analytics.js': ['text/javascript', analytics],
  'app.js': ['text/javascript', app],
  'fonts.css': ['text/css', 'footer{padding:12px 5%;opacity:.7}'],
  'icons.js': ['text/javascript', 'window.icons={}'],
}
const data: Record<string, unknown> = {
  featured: { items: names.slice(0, 6).map((n) => n.replace('Fountain pen', 'Travel pen')) },
  products: { items: names },
  suggest: { items: ['pen refills', 'pen case', 'pen nibs'] },
  stock: { label: 'In stock' },
  price: { label: '£22.50' },
  promo: { discount: 0.1 },
}

// Register with app.register(reference); hooks stay scoped to these routes.
export async function reference(app: FastifyInstance) {
  app.addHook('onRequest', async (_, res) => {
    res.header('Cache-Control', 'no-store')
  })
  type P = { Params: { env: string; name: string } }
  const env = (e: string) => ['staging', 'fixed'].includes(e)
  app.get<P>('/reference/:env/', async (req, res) =>
    env(req.params.env) ? res.type('text/html').send(pages.home) : res.code(404).send(),
  )
  app.get<P>('/reference/:env/:name', async (req, res) =>
    env(req.params.env) && pages[req.params.name]
      ? res.type('text/html').send(pages[req.params.name])
      : res.code(404).send(),
  )
  app.get<P>('/reference/:env/assets/:name', async (req, res) => {
    const a = assets[req.params.name]
    return a ? res.type(a[0]).send(a[1]) : res.code(404).send()
  })
  app.get<P>('/reference/:env/img/:name', async (req, res) =>
    res.type('image/svg+xml').send(svg(req.params.name)),
  )
  app.get<P>('/reference/:env/api/:name', async (req) => data[req.params.name] ?? { ok: true })
  app.post<P>('/reference/:env/api/:name', async (req, res) =>
    req.params.name === 'order' && req.params.env === 'staging'
      ? res.code(500).send({ ok: false })
      : (data[req.params.name] ?? { ok: true }),
  )
}
