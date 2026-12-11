// CrowdFlow Sniper — a deterministic pump.fun paper-trading bot (agent-fun/replay/v2).
//
// Idea: most launches die in their first slots. The ones worth a paper ticket are the
// launches where a real crowd shows up immediately — many distinct buyers pushing
// several SOL of net flow into the curve within ~10 slots of creation, with light
// selling and the creator still holding. We buy those once, sized at the harness
// cap of 100bps of real reserve (dev tuning showed scaling in after the crowd
// arrives buys the local top and destroys the edge), then exit with discipline
// instead of hope: bank half at +8%, take profit at +12%, stop at -8%, trail
// 4 points once up 4%, and never hold longer than about a dozen slots. A
// mint-pace probe relaxes the crowd bar only when round trips are falling
// behind the pace the 20-coin guardrail needs over a 6h window.
//
// No randomness, no wall clock: decisions depend only on the event stream, so two
// executions produce byte-identical action logs.

type Json = Record<string, any>;

const SOL = 1_000_000_000;

// Entry signal: a crowd, fast.
const CROWD_WINDOW_SLOTS = 10; // crowd must form within this many slots of creation
const MIN_BUYERS = 6; // distinct buyer wallets
const MIN_NET_FLOW = 8 * SOL; // net SOL into the curve
const MAX_SELL_RATIO = 0.25; // sells may be at most this share of buys (lamports)

// Sizing: cap per batch is 100bps of real reserve; scale in toward the target.
const TARGET_COST = 0.4 * SOL;
const MAX_BUYS_PER_MINT = 1;
const MIN_BUY = 0.015 * SOL; // comfortably above the 0.01 SOL round-trip bar
const ADDON_MAX_AGE = 14; // slots since creation; no chasing after that

// Exits, measured on estimated net-of-fees return vs average cost.
const BANK_AT = 0.08; // sell half
const TAKE_PROFIT = 0.12; // sell all
const STOP_LOSS = -0.08; // sell all
const TRAIL_ARM = 0.04; // trailing stop arms once peak return reaches this
const TRAIL_GAP = 0.04; // ...and fires this many points below the peak
const MAX_HOLD_SLOTS = 10;
const MAX_HOLD_BANKED_SLOTS = 14; // a banked runner gets a little more rope

// Guardrail pace: aim for 26 round trips per 6h (54_000 slots), above the
// 20-coin minimum, and relax the crowd bar only when falling behind that pace.
// The two relaxation tiers in onBatch are ordered: tier 2 (half pace) implies
// tier 1, so the stricter check is applied last and wins.
const PACE_TARGET = 26;
const PACE_WINDOW_SLOTS = 54_000;

const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 5000; // exits must fill; a rejected stop is worse than slippage

interface Candidate {
  mint: string;
  creator: string;
  bornSlot: number;
  buyers: Set<string>;
  buyLamports: number;
  sellLamports: number;
  creatorSold: boolean;
  virtualQuote: number;
  virtualToken: number;
  realQuote: number;
  complete: boolean;
}

interface PositionState {
  peakReturn: number;
  banked: boolean;
  firstFillSlot: number;
  buys: number;
  lastBuySlot: number;
  sellPendingUntil: number;
}

let maxOpenPositions = 5;
let maxOrderBps = 100;
let maxOrdersPerBatch = 16;
let orderCounter = 0;
let firstSlot = -1;

const candidates = new Map<string, Candidate>();
const positionState = new Map<string, PositionState>();
const pendingBuys = new Map<string, string>(); // client_id -> mint
const pendingBuyLamports = new Map<string, number>(); // client_id -> lamports
const tradedMints = new Set<string>(); // never re-enter a mint we already left
const roundTripped = new Set<string>();

function freshCandidate(mint: string, creator: string, bornSlot: number): Candidate {
  return {
    mint,
    creator,
    bornSlot,
    buyers: new Set<string>(),
    buyLamports: 0,
    sellLamports: 0,
    creatorSold: false,
    virtualQuote: 0,
    virtualToken: 0,
    realQuote: 0,
    complete: false,
  };
}

function stateFor(mint: string, slot: number): PositionState {
  let s = positionState.get(mint);
  if (!s) {
    s = {
      peakReturn: -Infinity,
      banked: false,
      firstFillSlot: slot,
      buys: 0,
      lastBuySlot: -100,
      sellPendingUntil: -1,
    };
    positionState.set(mint, s);
  }
  return s;
}

// Estimated return if we sold the whole position now: spot value, minus the
// constant-product price impact of our own sell, minus curve fees (~125bps).
function estimatedReturn(c: Candidate, tokens: number, cost: number): number {
  if (c.virtualToken <= 0 || c.virtualQuote <= 0 || cost <= 0) return 0;
  const spotValue = (tokens * c.virtualQuote) / c.virtualToken;
  const impactShare = Math.min(0.5, spotValue / c.virtualQuote);
  const netProceeds = spotValue * (1 - impactShare) * 0.9875;
  return netProceeds / cost - 1;
}

function crowdOk(c: Candidate, slot: number, relaxed: number): boolean {
  if (c.complete || c.creatorSold) return false;
  if (slot - c.bornSlot > CROWD_WINDOW_SLOTS) return false;
  const net = c.buyLamports - c.sellLamports;
  if (c.buyLamports <= 0 || c.sellLamports > MAX_SELL_RATIO * c.buyLamports) {
    if (relaxed < 2) return false;
    if (c.buyLamports <= 0 || c.sellLamports > 0.4 * c.buyLamports) return false;
  }
  if (relaxed === 0) return c.buyers.size >= MIN_BUYERS && net >= MIN_NET_FLOW;
  if (relaxed === 1) return c.buyers.size >= 4 && net >= 3 * SOL;
  return c.buyers.size >= 3 && net >= 1.5 * SOL;
}

function onBatch(batch: Json): Json[] {
  const slot: number = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const orders: Json[] = [];

  // --- fold fills -----------------------------------------------------------
  for (const f of batch.fills ?? []) {
    if (pendingBuys.has(f.client_id)) {
      const mint = pendingBuys.get(f.client_id) as string;
      pendingBuys.delete(f.client_id);
      pendingBuyLamports.delete(f.client_id);
      if (f.status === 'filled') {
        const s = stateFor(mint, slot);
        s.buys += 1;
        if (s.firstFillSlot === 0 || s.buys === 1) s.firstFillSlot = slot;
      }
    }
    if (f.side === 'sell' && f.status === 'filled') {
      const stillHeld = (batch.account.positions ?? []).some(
        (p: Json) => p.mint === f.mint && Number(p.token_amount) > 0,
      );
      if (!stillHeld) roundTripped.add(f.mint);
    }
  }

  // --- fold events ----------------------------------------------------------
  for (const e of batch.events ?? []) {
    if (e.event === 'CreateEvent') {
      const c = freshCandidate(e.mint, e.creator ?? e.user ?? '', e.slot);
      c.virtualQuote = Number(e.virtual_quote_reserves);
      c.virtualToken = Number(e.virtual_token_reserves);
      candidates.set(e.mint, c);
    } else if (e.event === 'TradeEvent') {
      let c = candidates.get(e.mint);
      if (!c) {
        // First seen through a trade: we do not know its birth slot, so it can
        // never pass the crowd window; track reserves only if we hold it.
        c = freshCandidate(e.mint, e.creator ?? '', -100000);
        candidates.set(e.mint, c);
      }
      c.virtualQuote = Number(e.virtual_quote_reserves);
      c.virtualToken = Number(e.virtual_token_reserves);
      c.realQuote = Number(e.real_quote_reserves);
      if (slot - c.bornSlot <= 30) {
        const amount = Number(e.quote_amount ?? e.sol_amount ?? 0);
        if (e.is_buy) {
          c.buyers.add(e.user);
          c.buyLamports += amount;
        } else {
          c.sellLamports += amount;
          if (e.user === c.creator) c.creatorSold = true;
        }
      }
    } else if (e.event === 'CompleteEvent') {
      const c = candidates.get(e.mint);
      if (c) c.complete = true;
    }
  }
  for (const m of batch.marks ?? []) {
    const c = candidates.get(m.mint);
    if (c) {
      c.virtualQuote = Number(m.virtual_quote_reserves);
      c.virtualToken = Number(m.virtual_token_reserves);
      c.realQuote = Number(m.real_quote_reserves);
    }
  }

  // --- current holdings -----------------------------------------------------
  // Token amounts can exceed float precision: keep the exact bigint for sell
  // orders (a rounded-up amount would be rejected as insufficient_tokens) and
  // use the float only for return estimates.
  const holdings = new Map<string, { tokens: number; tokensExact: bigint; cost: number }>();
  for (const p of batch.account.positions ?? []) {
    const tokensExact = BigInt(p.token_amount);
    if (tokensExact > 0n) {
      holdings.set(p.mint, {
        tokens: Number(tokensExact),
        tokensExact,
        cost: Number(p.cost_lamports),
      });
    }
  }
  for (const mint of [...positionState.keys()]) {
    if (!holdings.has(mint) && ![...pendingBuys.values()].includes(mint)) {
      positionState.delete(mint);
      tradedMints.add(mint);
    }
  }

  const cash = Number(batch.account.cash_lamports);
  let committedCash = 0;
  for (const v of pendingBuyLamports.values()) committedCash += v;
  const freeCash = cash - committedCash;

  // --- exits first ----------------------------------------------------------
  for (const [mint, h] of holdings) {
    if (orders.length >= maxOrdersPerBatch) break;
    const c = candidates.get(mint);
    if (!c || c.complete) continue;
    const s = stateFor(mint, slot);
    if (slot <= s.sellPendingUntil) continue;
    const r = estimatedReturn(c, h.tokens, h.cost);
    if (r > s.peakReturn) s.peakReturn = r;
    const heldSlots = slot - s.firstFillSlot;
    const maxHold = s.banked ? MAX_HOLD_BANKED_SLOTS : MAX_HOLD_SLOTS;

    let sellFraction = 0;
    if (r >= TAKE_PROFIT) sellFraction = 1;
    else if (r <= STOP_LOSS) sellFraction = 1;
    else if (s.peakReturn >= TRAIL_ARM && r <= s.peakReturn - TRAIL_GAP) sellFraction = 1;
    else if (heldSlots >= maxHold) sellFraction = 1;
    else if (!s.banked && r >= BANK_AT) sellFraction = 0.5;

    if (sellFraction > 0) {
      const tokenAmount = sellFraction >= 1 ? h.tokensExact : h.tokensExact / 2n;
      if (tokenAmount > 0n) {
        orders.push({
          side: 'sell',
          client_id: `o${++orderCounter}`,
          mint,
          token_amount: tokenAmount.toString(),
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        s.sellPendingUntil = slot + 3; // latency is 2 slots; do not double-sell
        if (sellFraction < 1) s.banked = true;
      }
    }
  }

  // --- entries --------------------------------------------------------------
  const pendingMints = new Set(pendingBuys.values());
  const committed = new Set<string>([...holdings.keys(), ...pendingMints]);
  let openSlots = maxOpenPositions - committed.size;

  // Pace check for the guardrail probe.
  const elapsed = slot - firstSlot;
  const expectedTrips = (PACE_TARGET * elapsed) / PACE_WINDOW_SLOTS;
  const tripsSoFar = roundTripped.size + holdings.size;
  let relaxed = 0;
  if (elapsed > 4000 && tripsSoFar < expectedTrips - 2) relaxed = 1;
  if (elapsed > 4000 && tripsSoFar < expectedTrips / 2 - 2) relaxed = 2;

  // Add-ons to held positions whose crowd is still arriving.
  for (const [mint, h] of holdings) {
    if (orders.length >= maxOrdersPerBatch) break;
    const c = candidates.get(mint);
    if (!c || c.complete || c.creatorSold) continue;
    const s = stateFor(mint, slot);
    if (s.buys >= MAX_BUYS_PER_MINT || pendingMints.has(mint)) continue;
    if (slot - c.bornSlot > ADDON_MAX_AGE) continue;
    if (slot - s.lastBuySlot < 2) continue;
    if (h.cost >= TARGET_COST) continue;
    if (c.buyLamports - c.sellLamports < MIN_NET_FLOW) continue;
    if (c.sellLamports > MAX_SELL_RATIO * c.buyLamports) continue;
    if (estimatedReturn(c, h.tokens, h.cost) < -0.04) continue;
    const cap = Math.floor((c.realQuote * maxOrderBps) / 10000);
    const size = Math.min(cap, TARGET_COST - h.cost, Math.floor(freeCash / 2));
    if (size >= MIN_BUY) {
      const id = `o${++orderCounter}`;
      orders.push({
        side: 'buy',
        client_id: id,
        mint,
        quote_lamports: String(size),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      pendingBuys.set(id, mint);
      pendingBuyLamports.set(id, size);
      s.lastBuySlot = slot;
    }
  }

  // Fresh entries, strongest net flow first (mint name breaks ties).
  if (openSlots > 0) {
    const fresh: Candidate[] = [];
    for (const c of candidates.values()) {
      if (committed.has(c.mint) || tradedMints.has(c.mint)) continue;
      if (crowdOk(c, slot, relaxed)) fresh.push(c);
    }
    fresh.sort((a, b) => {
      const d = b.buyLamports - b.sellLamports - (a.buyLamports - a.sellLamports);
      return d !== 0 ? d : a.mint < b.mint ? -1 : 1;
    });
    for (const c of fresh) {
      if (openSlots <= 0 || orders.length >= maxOrdersPerBatch) break;
      const cap = Math.floor((c.realQuote * maxOrderBps) / 10000);
      const target = TARGET_COST;
      const size = Math.min(cap, target, Math.floor(freeCash / 2));
      if (size < MIN_BUY) continue;
      const id = `o${++orderCounter}`;
      orders.push({
        side: 'buy',
        client_id: id,
        mint: c.mint,
        quote_lamports: String(size),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      pendingBuys.set(id, c.mint);
      pendingBuyLamports.set(id, size);
      const s = stateFor(c.mint, slot);
      s.lastBuySlot = slot;
      s.firstFillSlot = slot;
      openSlots -= 1;
    }
  }

  // --- prune stale candidates ----------------------------------------------
  if (candidates.size > 4000) {
    for (const [mint, c] of candidates) {
      if (!holdings.has(mint) && slot - c.bornSlot > 60) candidates.delete(mint);
    }
  }

  return orders;
}

async function main(): Promise<void> {
  process.stdin.setEncoding('utf8');
  let buffer = '';
  for await (const chunk of process.stdin) {
    buffer += chunk as string;
    let idx = buffer.indexOf('\n');
    while (idx >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf('\n');
      if (!line) continue;
      const msg = JSON.parse(line) as Json;
      if (msg.type === 'hello') {
        maxOpenPositions = msg.caps?.max_open_positions ?? maxOpenPositions;
        maxOrderBps = msg.caps?.max_order_bps_of_real_reserve ?? maxOrderBps;
        maxOrdersPerBatch = msg.caps?.max_orders_per_batch ?? maxOrdersPerBatch;
      } else if (msg.type === 'batch') {
        const orders = onBatch(msg);
        process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
      } else if (msg.type === 'done') {
        return;
      }
    }
  }
}

await main();
