import '@fontsource-variable/bricolage-grotesque/wdth.css';
import '@fontsource-variable/figtree';
import './style.css';
import { audit, availableFor, buy, onChange, onLog, ordersFor, SHARDS, shardName, shows, start, state, type BuyResult } from './engine.ts';

const $ = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel)!;
const money = (cents: number) => `Rs ${(cents / 100).toLocaleString('en')}`;
const plural = (n: number, one: string) => `${n.toLocaleString('en')} ${one}${n === 1 ? '' : 's'}`;
const ME = 'you';
let show = shows[0]!, qty = 2;

// --- Seating plan: nine rows of arcs facing the stage, best seats first ------
const NS = 'http://www.w3.org/2000/svg';
const svg = $<SVGSVGElement>('#seats');
const seatEls: SVGCircleElement[] = [];
{
  const stage = document.createElementNS(NS, 'path');
  stage.setAttribute('d', 'M210 34 Q350 74 490 34 L470 8 Q350 34 230 8 Z');
  stage.setAttribute('class', 'stage');
  svg.append(stage);
  const rows = [20, 24, 28, 31, 34, 37, 40, 42, 44]; // 300
  const spots: { x: number; y: number; rank: number }[] = [];
  rows.forEach((n, r) => {
    const radius = 128 + r * 36, spread = 0.98 - r * 0.012;
    for (let i = 0; i < n; i++) {
      const t = (i / (n - 1) - 0.5) * 2; // -1 to 1 across the row
      const angle = Math.PI / 2 - t * spread;
      spots.push({ x: 350 + Math.cos(angle) * radius * 0.98, y: -8 + Math.sin(angle) * radius, rank: r + Math.abs(t) * 4 });
    }
  });
  spots.sort((a, b) => a.rank - b.rank);
  for (const s of spots) {
    const c = document.createElementNS(NS, 'circle');
    c.setAttribute('cx', s.x.toFixed(1)); c.setAttribute('cy', s.y.toFixed(1)); c.setAttribute('r', '6.4');
    svg.append(c); seatEls.push(c);
  }
}

// Orders buy a number of seats; the plan gives each order the best free spots and keeps them.
const taken = new Map<string, (string | null)[]>(shows.map((s) => [s.id, Array(s.seats).fill(null)]));

async function drawShow() {
  const current = show;
  const [orders, left] = await Promise.all([ordersFor(current.id), availableFor(current.id)]);
  if (current !== show) return;
  const spots = taken.get(current.id)!;
  const live = new Map(orders.filter((o) => o.status !== 'failed').map((o) => [o.id, o]));
  const placed = new Set(spots);
  let next = 0;
  for (const o of live.values()) {
    if (placed.has(o.id)) continue;
    for (let n = o.quantity; n > 0 && next < spots.length; next++) if (!spots[next]) { spots[next] = o.id; n--; }
  }
  spots.forEach((id, i) => {
    const o = id ? live.get(id) : undefined;
    const cls = !o ? '' : o.status === 'paid' ? (o.user === ME ? 'mine' : 'paid') : (o.user === ME ? 'mine held' : 'held');
    if (seatEls[i]!.getAttribute('class') !== cls) seatEls[i]!.setAttribute('class', cls);
  });
  $('#left').textContent = String(left);
  svg.setAttribute('aria-label', `Seating plan: ${left} of ${current.seats} seats free`);
  const words: Record<string, string> = { paid: 'paid', pending: 'paying', review: 'being checked', failed: 'declined' };
  $('#mine').replaceChildren(...orders.filter((o) => o.user === ME).reverse().map((o) => {
    const li = document.createElement('li');
    li.dataset.status = o.status;
    li.innerHTML = `<b>${plural(o.quantity, 'seat')}</b><span>${o.id.slice(0, 8)}</span><em>${words[o.status]}</em>`;
    return li;
  }));
}

// --- Backstage ----------------------------------------------------------------
function drawParts() {
  document.querySelectorAll<HTMLElement>('#servers button').forEach((b, i) => {
    const s = state.servers[i]!;
    b.setAttribute('aria-checked', String(s.up));
    b.querySelector('small')!.textContent = s.up ? `${plural(s.handled, 'request')}` : 'switched off';
  });
  $('#waiting').textContent = state.waiting.toLocaleString('en');
  $('#waiting').toggleAttribute('data-busy', state.waiting > 0);
  const pay = $('#pay');
  pay.setAttribute('aria-checked', String(state.paymentsUp));
  pay.innerHTML = `<b>Provider</b><small>${state.paymentsUp ? `${plural(state.charges.size, 'charge')}` : 'switched off'}</small>`;
  $('#circuit').textContent = {
    closed: 'Charged by a worker, safe to retry.',
    open: 'Circuit open: calls are paused.',
    'half-open': 'Testing with one call.',
  }[state.circuit];
}

async function drawBooks() {
  const a = await audit();
  const row = (label: string, value: string, ok?: boolean) =>
    `<tr${ok === undefined ? '' : ` data-ok="${ok}"`}><th scope="row">${label}</th><td>${value}</td></tr>`;
  $('#books').innerHTML =
    row('Seats in all shows', a.seats.toLocaleString('en')) +
    row('Held or sold + still free', `${a.held} + ${a.left}`) +
    row('Seats sold twice', a.seatsOk ? 'None' : 'Found a mismatch', a.seatsOk) +
    row('Paid orders / charges', `${a.paid} / ${a.charges}`) +
    // Between a charge and its order update the two differ for a moment.
    row('Charged twice', a.moneyOk ? 'None' : state.waiting ? 'Settling…' : 'Found a mismatch', a.moneyOk || state.waiting > 0);
}

// Redraw at most every 120 ms, however fast orders arrive.
let dirty = false, drawing = false;
async function redraw() {
  dirty = true;
  if (drawing) return;
  drawing = true;
  while (dirty) {
    dirty = false;
    drawParts();
    await drawShow();
    await drawBooks();
    await new Promise((r) => setTimeout(r, 120));
  }
  drawing = false;
}

function say(line: string) {
  const li = document.createElement('li');
  li.textContent = line;
  $('#log').prepend(li);
  while ($('#log').children.length > 7) $('#log').lastElementChild!.remove();
}

// --- Choosing and buying --------------------------------------------------------
function pick(i: number) {
  show = shows[i]!;
  document.body.dataset.show = String(i);
  $('#name').textContent = show.name; $('#place').textContent = show.place; $('#when').textContent = show.when;
  $('#said').textContent = '';
  document.querySelectorAll('#shows button').forEach((b, n) => b.setAttribute('aria-pressed', String(n === i)));
  document.querySelectorAll('#shards > div').forEach((d, n) => d.toggleAttribute('data-here', shardName(show.id) === `Database ${n + 1}`));
  setQty(qty);
}
function setQty(n: number) {
  qty = Math.max(1, Math.min(8, n));
  $('#qty').textContent = String(qty);
  $('#price').textContent = money(show.priceCents * qty);
  $<HTMLButtonElement>('#less').disabled = qty === 1;
  $<HTMLButtonElement>('#more').disabled = qty === 8;
}
const told: Record<BuyResult['kind'], string> = {
  created: 'Your seats are held. Payment runs in the background.',
  replayed: 'That was the same request, so you still have one order.',
  sold_out: 'Not enough seats left. Try fewer seats or another show.',
  busy: 'Too many requests from you. Wait a second and try again.',
  down: 'No server is switched on. Turn one on backstage and try again.',
  failed: 'The order could not be saved. Try again.',
};

$('#buy').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#said').textContent = told[(await buy(show.id, ME, qty, crypto.randomUUID())).kind];
  redraw();
});
$('#twice').addEventListener('click', async () => {
  const key = crypto.randomUUID(), at = show;
  const both = await Promise.all([buy(at.id, ME, qty, key), buy(at.id, ME, qty, key)]);
  const ids = new Set(both.flatMap((r) => ('order' in r ? [r.order.id] : [])));
  $('#said').textContent = both.every((r) => 'order' in r) && ids.size === 1
    ? 'Two requests arrived, one order was made.' : told[both.find((r) => !('order' in r))?.kind ?? 'failed'];
  redraw();
});
$('#less').addEventListener('click', () => setQty(qty - 1));
$('#more').addEventListener('click', () => setQty(qty + 1));

let crowd = 0;
$('#rush').addEventListener('click', async () => {
  const button = $<HTMLButtonElement>('#rush'), at = show, wave = ++crowd, retriedBefore = state.retried;
  button.disabled = true;
  $('#rushed').textContent = 'Selling…';
  const count = { orders: 0, seats: 0, refused: 0, lost: 0 };
  // Everyone clicks within four seconds, most of them early: slow enough to watch and interfere.
  await Promise.all(Array.from({ length: 1000 }, async (_, buyer) => {
    await new Promise((r) => setTimeout(r, 4000 * Math.random() ** 1.3));
    const seats = 1 + (buyer % 3);
    const r = await buy(at.id, `crowd-${wave}-${buyer}`, seats, crypto.randomUUID());
    if ('order' in r) { count.orders++; count.seats += seats; }
    else if (r.kind === 'sold_out') count.refused++;
    else count.lost++;
  }));
  const retried = state.retried - retriedBefore;
  $('#rushed').textContent = count.lost === 1000
    ? 'No server was switched on, so nobody got through. Turn one on and try again.'
    : `Done. ${plural(count.orders, 'buyer')} got ${plural(count.seats, 'seat')}, ${plural(count.refused, 'buyer')} heard “sold out”.`;
  say(`1,000 buyers for ${at.name}: ${plural(count.seats, 'seat')} sold.`);
  if (retried) say(`${plural(retried, 'request')} hit a dead server and moved to another with the same key.`);
  if (count.lost) say(`${plural(count.lost, 'buyer')} found no server.`);
  button.disabled = false;
  redraw();
});

// --- Set the stage ----------------------------------------------------------------
shows.forEach((s, i) => {
  const b = document.createElement('button');
  b.type = 'button'; b.textContent = s.name;
  b.addEventListener('click', () => { pick(i); redraw(); });
  $('#shows').append(b);
});
state.servers.forEach((s) => {
  const b = document.createElement('button');
  b.type = 'button'; b.setAttribute('role', 'switch');
  b.innerHTML = `<b>${s.name}</b><small></small>`;
  b.addEventListener('click', () => {
    s.up = !s.up;
    say(s.up ? `${s.name} is back.` : `${s.name} was switched off. The load balancer sends buyers elsewhere.`);
    drawParts();
  });
  $('#servers').append(b);
});
for (let i = 0; i < SHARDS; i++) {
  const names = shows.filter((s) => shardName(s.id) === `Database ${i + 1}`).map((s) => s.name).join(', ');
  const d = document.createElement('div');
  d.innerHTML = `<b>Database ${i + 1}</b><small>${names || 'No shows yet'}</small>`;
  $('#shards').append(d);
}
$('#pay').addEventListener('click', () => {
  state.paymentsUp = !state.paymentsUp;
  say(state.paymentsUp ? 'Payment provider is back.' : 'Payment provider was switched off. You can still buy.');
  drawParts();
});
onChange(() => void redraw());
onLog(say);
pick(0);
drawParts();
try {
  await start();
  const go = $<HTMLButtonElement>('#buy .go');
  go.textContent = 'Buy tickets';
  for (const b of [go, $<HTMLButtonElement>('#twice'), $<HTMLButtonElement>('#rush')]) b.disabled = false;
  say('Two databases started in your browser. The box office is open.');
  redraw();
} catch (err) {
  console.error(err);
  $('#buy .go').textContent = 'Could not start';
  $('#said').textContent = 'Postgres could not start in this browser. Try a current version of Chrome, Firefox or Safari.';
}
