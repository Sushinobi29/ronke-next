/**
 * The day's shared chain state.
 *
 * Two layers, because this runs on serverless and the public Ronin node is
 * not generous:
 *
 *   1. A **seed** — the whole day up to some block — cached across instances
 *      via the Next data cache. A cold lambda reads it instead of re-scanning
 *      the day, which is what made the board rate-limit itself: every new
 *      instance was independently walking ~290 requests' worth of logs.
 *   2. A cheap **forward scan** in process, from the seed's block to head.
 *      That is a request or two however long the instance lives.
 *
 * Both go through the throttle in chain.ts, so even a cold seed cannot burst
 * past what the node will serve.
 */

import { unstable_cache } from "next/cache";
import { seasonAt } from "@/lib/quests/season";
import {
  blockNumber,
  currentLogWindow,
  callData,
  fromWei,
  getLogsRange,
  LogWindowNarrowed,
  multicall,
  padUint,
  toAddress,
  toBigInt,
  toNumber,
  transactionLogs,
  transactionPayment,
  transactionSender,
  words,
  type Log,
} from "./chain";
import {
  AGE_OF_RONKE,
  COLLECTIONS,
  FORTUNE_SPIN,
  MINES_TABLES,
  POOLS,
  BARRACKS_TRAINING,
  SELECTORS,
  SWAP_TOPIC,
  TOKEN_SINKS,
  TOKENS,
  TRANSFER_TOPIC,
  HORSKE_MARKETS,
  HORSKE_MARKET_OF,
  HORSKE_RACES,
} from "./contracts";
import {
  blockAtSecond,
  readDaily,
  readMinesWindow,
  type AorPlay,
  type RacePlay,
  type DayBuy,
  type MinesRound,
} from "./read";
import { fetchFloorRon, fetchSales, type Sale } from "./market";
import { dayIndex, dayStart, questResults, scoreDay } from "./daily";
import {
  priorSweepStreaks,
  readFeatured,
  readPools,
  readQuota,
  recordMany,
  readDayState,
  socialVerifiedOn,
  sweptOn,
  writeDayState,
} from "./store";
import { bigDaysGivenMany, givenBefore, poolOnDay } from "./pool";

/** How long a cached seed stands before one instance refreshes it. */
const SEED_TTL_S = 300;
/**
 * How long the seed may spend walking the day's logs back. It is built once
 * every five minutes and shared by every visitor, so this is the cheapest
 * time on the board — and the difference between everyone starting the day
 * mostly covered and everyone starting it at one slice.
 */
const SEED_SCAN_BUDGET_MS = 25_000;
/**
 * Windows of 200 blocks to scan per pass, per contract.
 *
 * The public node enforces a sustained quota, not just a burst cap: a single
 * full-day scan is ~150 windows per contract and reliably exhausts it, after
 * which even eth_blockNumber is refused. So the day is covered a slice at a
 * time — newest first, walking back toward midnight over successive passes —
 * and the spin / Age of Ronke quests fill in within a few minutes instead of
 * failing outright.
 */
const MAX_WINDOWS = 12;
const WINDOW = 200;
/** How long the in-process forward scan stands. */
const TTL_MS = 30_000;
/** A forced refresh still will not re-read anything younger than this. */
const FLOOR_MS = 8_000;
/**
 * Mines ids one pass will catch up on, per table. Only a stalled instance
 * ever reaches it; a normal pass reads the handful of rounds run in the last
 * thirty seconds.
 */
const MAX_CATCHUP = 400;
/**
 * A Mines round that has not resolved yet. Re-read until it does, so a late
 * settlement is not lost to a cursor that has already gone past.
 */
const OPEN_STATUS = 0;
const MAX_RECHECK = 150;

export interface TodayState {
  day: number;
  at: number;
  startBlock: number;
  rounds: MinesRound[];
  spins: Map<string, number>;
  /** RON spent spinning today, by wallet — the settle event carries the total. */
  spinRon: Map<string, number>;
  aor: Map<string, AorPlay>;
  /** RON spent buying $RONKE and $RONKESTR today, by wallet. */
  buys: Map<string, DayBuy>;
  /**
   * RON paid for a Ronkeverse monke today, by wallet, read off the collection
   * rather than the marketplace — a purchase is a purchase whichever venue
   * matched it.
   */
  monkeBuys: Map<string, number>;
  /** Units sent to train in a barracks today, by wallet. */
  training: Map<string, number>;
  /** RON spent on each token today, read from the tokens arriving. */
  tokenBuys: Map<string, DayBuy>;
  /** Horske races entered, won, and in which markets, by wallet. */
  races: Map<string, RacePlay>;
  /** Marketplace side, read over GraphQL rather than the node. */
  floorRon: number;
  sales: Sale[];
  /** The spin, Age of Ronke and buy quests could not be read this pass. */
  logsMissing: boolean;
  /** 0-1: how much of the day's logs are accounted for. Climbs as slices land. */
  logCoverage: number;
  error: string | null;
}

/** The seed crosses a cache boundary, so it has to be plain JSON. */
interface Seed {
  atBlock: number;
  /** Oldest block whose logs are accounted for. Walks back toward midnight. */
  coveredFrom: number;
  startBlock: number;
  rounds: MinesRound[];
  spins: [string, number][];
  spinRon: [string, number][];
  aor: [string, { plays: number; labels: string[]; ronkeSpent: number }][];
  buys: [string, DayBuy][];
  /** Monke purchases read off the collection, buyer -> RON paid. */
  monkeBuys: [string, number][];
  /** Units sent to train today, by wallet. */
  training: [string, number][];
  /** Token buys read from tokens arriving, whatever the route. */
  tokenBuys: [string, DayBuy][];
  /** Horske racing, by wallet. The market set travels as a list. */
  races: [string, { races: number; wins: number; markets: string[] }][];
  /** Where each Mines table's id counter stood when the rounds were read. */
  minesLatest: [string, number][];
  /** True when the walk back ran out of pages before it reached midnight. */
  minesTruncated: boolean;
  /** True when the log scan failed and the spin / Age of Ronke / buy quests
   *  are therefore unread. The rest of the board is still good. */
  logsMissing: boolean;
}

/* -------------------------------------------------------------- log parsing */

function collect(
  spinLogs: { topics: string[] }[],
  aorLogs: { topics: string[]; data: string }[],
  spins: Map<string, number>,
  spinRon: Map<string, number>,
  aor: Map<string, AorPlay>
) {
  for (const log of spinLogs) {
    const spinner = toAddress(log.topics[2]?.replace(/^0x/, ""))?.toLowerCase();
    if (!spinner || /^0x0+$/.test(spinner)) continue;
    spins.set(spinner, (spins.get(spinner) ?? 0) + 1);
    // topic3 is the total RON the spin was paid for.
    const paid = fromWei(toBigInt(log.topics[3]?.replace(/^0x/, "") ?? ""));
    spinRon.set(spinner, (spinRon.get(spinner) ?? 0) + paid);
  }

  for (const log of aorLogs) {
    const player = toAddress(log.topics[1]?.replace(/^0x/, ""))?.toLowerCase();
    if (!player || /^0x0+$/.test(player)) continue;

    const w = words(log.data);
    if (w.length < 6) continue;
    let label = "";
    try {
      label = Buffer.from(w[5].slice(0, toNumber(w[4]) * 2), "hex").toString("utf8");
    } catch {
      continue;
    }

    const entry = aor.get(player) ?? { plays: 0, labels: new Set<string>(), ronkeSpent: 0 };
    entry.plays += 1;
    entry.labels.add(label);
    entry.ronkeSpent += fromWei(toBigInt(w[1]));
    aor.set(player, entry);
  }
}

/**
 * The two tokens with a pair in this scan. Ronka has none here — it is read
 * from the tokens arriving instead, which sees every route and needs no pool.
 */
const POOL_SIDE = new Map<string, keyof typeof POOLS>([[POOLS.ronke.address, "ronke"]]);

/**
 * The day's buys, from the pairs' own Swap events.
 *
 * Neither indexed address on a Swap is the buyer — both are normally the
 * aggregator the player clicked through — so each swap costs one transaction
 * lookup to attribute. At this pool's volume that is a few dozen requests a
 * day, and several swaps in one transaction only pay for it once.
 *
 * What counts is the RON that went in, not the tokens that came out. That is
 * what the quest asks for, and it is the only reading $RONKESTR's 10% tax
 * cannot shrink below the bar a player actually cleared.
 */
async function collectBuys(swapLogs: Log[], buys: Map<string, DayBuy>) {
  const senders = new Map<string, string | null>();

  for (const log of swapLogs) {
    const side = POOL_SIDE.get(log.address.toLowerCase());
    if (!side) continue;

    const w = words(log.data);
    if (w.length < 4) continue;

    // (amount0In, amount1In, amount0Out, amount1Out), and which of the pair is
    // WRON is not the same in both pools.
    const wronIsToken0 = POOLS[side].wronIsToken0;
    const ronIn = toBigInt(wronIsToken0 ? w[0] : w[1]);
    const tokenOut = toBigInt(wronIsToken0 ? w[3] : w[2]);
    // RON in and tokens out is a buy. The other direction is somebody selling.
    if (ronIn <= BigInt(0) || tokenOut <= BigInt(0)) continue;

    const hash = log.transactionHash;
    if (!senders.has(hash)) senders.set(hash, await transactionSender(hash));
    const buyer = senders.get(hash);
    if (!buyer || /^0x0+$/.test(buyer)) continue;

    const entry: DayBuy = buys.get(buyer) ?? { ronke: 0, ronkestr: 0, ronka: 0 };
    entry[side] += fromWei(ronIn);
    buys.set(buyer, entry);
  }
}

/**
 * The day's monke purchases, read off the collection itself.
 *
 * The marketplace feed only knows about sales made on the marketplace. A
 * player who buys the same monke through Seaport is buying it just as much,
 * and the board told them it did not count — the first day of the season had
 * people posting transaction hashes in chat asking why.
 *
 * The chain does not care which venue moved it: one Transfer filter over the
 * collection catches every one. Price comes from the transaction, which is
 * also what keeps this honest — a monke handed between two wallets carries no
 * value and stays under the quest's floor, so a gift cannot pay like a buy.
 */
async function collectMonkeBuys(transferLogs: Log[], monkeBuys: Map<string, number>) {
  const paid = new Map<string, { from: string; value: number } | null>();
  const receipts = new Map<string, Log[]>();

  for (const log of transferLogs) {
    // ERC-721: [topic, from, to, tokenId]. A 20-byte Transfer with no tokenId
    // is an ERC-20 sharing the signature, and not what this is looking for.
    if (log.topics.length < 4) continue;
    const to = toAddress(log.topics[2]?.replace(/^0x/, ""))?.toLowerCase();
    if (!to || /^0x0+$/.test(to)) continue;

    const hash = log.transactionHash;
    if (!paid.has(hash)) paid.set(hash, await transactionPayment(hash));
    const tx = paid.get(hash);
    let ron = tx?.value ?? 0;

    /**
     * Nothing on the transaction itself means one of three things: a gift, a
     * sale settled in wrapped RON, or a purchase routed through an aggregator
     * that swapped something else first. The last is not exotic — a player
     * paying with $RONKE goes through one, and the wrapped RON then moves
     * between contracts without ever touching either the buyer's wallet or
     * the seller's.
     *
     * What separates all three is who sent the transaction. A buyer buys from
     * their own wallet; a gift arrives in a transaction somebody else sent.
     * So when the wallet receiving the monke is also the wallet that asked
     * for it, the wrapped RON that moved on inside it is what the purchase
     * cost. Only transfers that look free are read this way.
     */
    if (ron <= 0) {
      if (!receipts.has(hash)) receipts.set(hash, await transactionLogs(hash));
      const inside = receipts.get(hash)!;
      /**
       * Who sent the transaction says which shape this is.
       *
       * A buyer who clicks buy sends it themselves, and the wrapped RON moves
       * on through whatever router they went via — possibly never touching
       * their own address. An accepted offer is the other way round: the
       * seller sends it, and the buyer's wrapped RON is pulled out of their
       * wallet inside it. Reading the wrong side of that gets a real purchase
       * priced at nothing, which is how offers came to not count at all.
       */
      ron = tx?.from === to ? wronSpent(inside, to) : wronPaidBy(inside, to);

      /**
       * Still nothing, and they paid in $RONKE.
       *
       * A swap straight from $RONKE into another token never touches RON or
       * wrapped RON, so a purchase that cost a hundred RON of $RONKE read as
       * free and the quest said nothing had happened. What they spent is
       * worth what the pair says it is worth, so price it there.
       */
      if (ron <= 0 && tx?.from === to) {
        const paid = tokenPaidBy(inside, TOKENS.RONKE, to);
        if (paid > 0) ron = paid * (await ronkePrice());
      }
    }
    if (ron <= 0) continue;

    // Several monkes in one transaction share its value; the quest asks what
    // a purchase cost, so the largest single reading is the honest one.
    monkeBuys.set(to, Math.max(monkeBuys.get(to) ?? 0, ron));
  }
}

/**
 * The day's token buys, read from the tokens arriving rather than from a pool.
 *
 * The pair's Swap event only sees buys routed through that pair, and the
 * router does not promise that. A player paid 127 RON for $RONKE and it went
 * WRON to one token to another to $RONKE through two concentrated-liquidity
 * pools, touching none of the pairs this watched — so the quest said nothing
 * happened, to a player holding the tokens. Watching more pools only moves
 * the edge: the route is whatever priced best at that moment.
 *
 * So a buy is what it is from the buyer's side: tokens arriving, in a
 * transaction the buyer sent, that paid RON. Rewards and gifts arrive in a
 * transaction somebody else sent, or one that paid nothing, and price at zero.
 * One count per transaction per token, however many hops delivered it.
 */
async function collectTokenBuys(tokenLogs: Log[], tokenBuys: Map<string, DayBuy>) {
  // A transaction lives in one block, so it only ever arrives in one pass;
  // this only has to stop a multi-hop route that delivered twice counting twice.
  const counted = new Set<string>();
  const txs = new Map<string, { from: string; value: number } | null>();
  const receipts = new Map<string, Log[]>();

  for (const log of tokenLogs) {
    // ERC-20: [topic, from, to]. Anything with a tokenId is not these tokens.
    if (log.topics.length !== 3) continue;
    const which = log.address.toLowerCase();
    const side =
      which === TOKENS.RONKE ? "ronke" : which === TOKENS.RONKESTR ? "ronkestr" : "ronka";
    const to = toAddress(log.topics[2]?.replace(/^0x/, ""))?.toLowerCase();
    if (!to || TOKEN_SINKS.has(to)) continue;

    const hash = log.transactionHash;
    const key = `${hash}|${to}|${side}`;
    if (counted.has(key)) continue;

    if (!txs.has(hash)) txs.set(hash, await transactionPayment(hash));
    const tx = txs.get(hash);
    // Tokens that arrived in somebody else's transaction were sent, not bought.
    if (!tx || tx.from !== to) continue;

    let ron = tx.value;
    if (ron <= 0) {
      if (!receipts.has(hash)) receipts.set(hash, await transactionLogs(hash));
      ron = wronSpent(receipts.get(hash)!, to);
    }
    counted.add(key);
    if (ron <= 0) continue;

    const entry: DayBuy = tokenBuys.get(to) ?? { ronke: 0, ronkestr: 0, ronka: 0 };
    entry[side] += ron;
    tokenBuys.set(to, entry);
  }
}

/** Units sent to train today, by wallet. The player is indexed on the event. */
/**
 * Racing, from the two Horske events.
 *
 * Entering is counted off RacePlaced and winning off RaceSettled, because a
 * race settles some seconds after it is placed and the placing event cannot
 * know the result. Both carry the player in topic2; the market is the log's
 * own address, which is what makes "two different stables" countable without
 * decoding a stake token.
 */
function collectRaces(placed: Log[], settled: Log[], races: Map<string, RacePlay>) {
  const entry = (player: string): RacePlay => {
    const found = races.get(player) ?? { races: 0, wins: 0, markets: new Set<string>() };
    races.set(player, found);
    return found;
  };

  for (const log of placed) {
    const player = toAddress(log.topics[2]?.replace(/^0x/, ""))?.toLowerCase();
    if (!player || /^0x0+$/.test(player)) continue;
    const found = entry(player);
    found.races += 1;
    const market = HORSKE_MARKET_OF[log.address?.toLowerCase() ?? ""];
    if (market) found.markets.add(market);
  }

  for (const log of settled) {
    const player = toAddress(log.topics[2]?.replace(/^0x/, ""))?.toLowerCase();
    if (!player || /^0x0+$/.test(player)) continue;
    // data is (lane, place, amount, payout, raceNumber, secret, order);
    // place is the second word and 1 is the win.
    const w = words(log.data);
    if (w.length < 2 || toNumber(w[1]) !== 1) continue;
    entry(player).wins += 1;
  }
}

function collectTraining(trainLogs: Log[], training: Map<string, number>) {
  for (const log of trainLogs) {
    const player = toAddress(log.topics[1]?.replace(/^0x/, ""))?.toLowerCase();
    if (!player || /^0x0+$/.test(player)) continue;
    // data is (barracksId, units, amount); one event can train several.
    const w = words(log.data);
    const units = w.length > 1 ? Math.max(1, toNumber(w[1])) : 1;
    training.set(player, (training.get(player) ?? 0) + units);
  }
}

/**
 * Wrapped RON leaving the buyer's own wallet, in RON. What an accepted offer
 * looks like: the seller sends the transaction and the buyer's tokens are
 * pulled out of their wallet inside it.
 */
function wronPaidBy(logs: Log[], buyer: string): number {
  let total = 0;
  for (const log of logs) {
    if (log.address.toLowerCase() !== TOKENS.WRON) continue;
    if (log.topics[0] !== TRANSFER_TOPIC || log.topics.length < 3) continue;
    const from = toAddress(log.topics[1]?.replace(/^0x/, ""))?.toLowerCase();
    if (from !== buyer) continue;
    total += fromWei(toBigInt(log.data.replace(/^0x/, "")));
  }
  return total;
}

/**
 * What a token is worth in RON, from the pair's own reserves.
 *
 * Read once per pass and held: it is two numbers from one call, and the
 * price does not move enough inside a single scan to matter.
 */
let ronPerToken: { at: number; ronke: number } | null = null;

async function ronkePrice(): Promise<number> {
  if (ronPerToken && Date.now() - ronPerToken.at < 60_000) return ronPerToken.ronke;
  try {
    const [res] = await multicall([
      { target: POOLS.ronke.address, data: SELECTORS.getReserves },
    ]);
    const w = words(res ?? "0x");
    if (w.length < 2) return ronPerToken?.ronke ?? 0;
    // The RONKE pair holds WRON as token0.
    const wron = fromWei(toBigInt(w[0]));
    const ronke = fromWei(toBigInt(w[1]));
    const price = ronke > 0 ? wron / ronke : 0;
    ronPerToken = { at: Date.now(), ronke: price };
    return price;
  } catch {
    return ronPerToken?.ronke ?? 0;
  }
}

/** What one wallet spent of a token inside a transaction. */
function tokenPaidBy(logs: Log[], token: string, payer: string): number {
  let total = 0;
  for (const log of logs) {
    if (log.address.toLowerCase() !== token) continue;
    if (log.topics[0] !== TRANSFER_TOPIC || log.topics.length < 3) continue;
    const from = toAddress(log.topics[1]?.replace(/^0x/, ""))?.toLowerCase();
    if (from !== payer) continue;
    total += fromWei(toBigInt(log.data.replace(/^0x/, "")));
  }
  return total;
}

/**
 * What a purchase cost, read from the wrapped RON moving inside its
 * transaction: the largest single amount that ends up somewhere other than
 * the buyer. Largest rather than total because a route through an aggregator
 * leaves a trail of dust either side of the real number, and anything coming
 * back to the buyer is change, not price.
 */
function wronSpent(logs: Log[], buyer: string): number {
  let most = 0;
  for (const log of logs) {
    if (log.address.toLowerCase() !== TOKENS.WRON) continue;
    // ERC-20 Transfer: [topic, from, to], value in data.
    if (log.topics[0] !== TRANSFER_TOPIC || log.topics.length < 3) continue;
    const to = toAddress(log.topics[2]?.replace(/^0x/, ""))?.toLowerCase();
    if (to === buyer) continue;
    most = Math.max(most, fromWei(toBigInt(log.data.replace(/^0x/, ""))));
  }
  return most;
}

async function scan(from: number, to: number) {
  if (from > to)
    return {
      spinLogs: [], aorLogs: [], swapLogs: [], monkeLogs: [], trainLogs: [], tokenLogs: [],
      raceLogs: [], raceSettleLogs: [],
    };
  // Sequential, not parallel: the throttle paces them either way, and one at a
  // time keeps a slow scan from starving the rest of the request.
  const spinLogs = await getLogsRange(FORTUNE_SPIN.pack, FORTUNE_SPIN.settleTopic, from, to);
  const aorLogs = await getLogsRange(AGE_OF_RONKE.play, AGE_OF_RONKE.playTopic, from, to);
  // One pair left to watch here: $RONKESTR moved off RON and is priced from
  // what the buyer spent instead, like every other token.
  const swapLogs = await getLogsRange(POOLS.ronke.address, SWAP_TOPIC, from, to);
  const monkeLogs = await getLogsRange(COLLECTIONS.ronkeverse, TRANSFER_TOPIC, from, to);
  const trainLogs = await getLogsRange(
    BARRACKS_TRAINING.contract,
    BARRACKS_TRAINING.startTopic,
    from,
    to
  );
  // Both tokens in one filter, the way the pairs share one above.
  const tokenLogs = await getLogsRange(
    [TOKENS.RONKE, TOKENS.RONKESTR, TOKENS.RONKA],
    TRANSFER_TOPIC,
    from,
    to
  );
  // Every race market in one filter: they are the same contract eight times
  // over, and a quest asking for "a race" does not care which.
  const raceLogs = await getLogsRange(HORSKE_MARKETS, HORSKE_RACES.placedTopic, from, to);
  // Entering a race and finishing it are separate events, and only the second
  // says where the horse came in.
  const raceSettleLogs = await getLogsRange(HORSKE_MARKETS, HORSKE_RACES.settledTopic, from, to);
  return {
    spinLogs, aorLogs, swapLogs, monkeLogs, trainLogs, tokenLogs, raceLogs, raceSettleLogs,
  };
}

/**
 * A pass over part of the day, sliced to what the endpoint will serve.
 *
 * The first ask of a process is deliberately optimistic — a dedicated node
 * hands over the whole day in one request, and the only way to find that out
 * is to ask for it. When the public node refuses instead, that answer arrives
 * as LogWindowNarrowed, and the same pass is re-cut to a slice that fits.
 * Without the re-cut the refusal would be paid for twice: once for the wasted
 * request, and again walking a whole day in 200-block windows.
 */
async function scanSlice(to: number, floor: number) {
  const from = sliceFrom(to, floor);
  try {
    return { from, ...(await scan(from, to)) };
  } catch (error) {
    if (!(error instanceof LogWindowNarrowed)) throw error;
    const narrowed = sliceFrom(to, floor);
    return { from: narrowed, ...(await scan(narrowed, to)) };
  }
}

/**
 * The pass that keeps up with the head of the chain. Its range is small and
 * has to be covered exactly — the cursor moves to head afterwards, so a slice
 * would leave a hole nothing goes back for. A narrowed window just means
 * asking again, this time in windows the endpoint will serve.
 */
async function scanForward(from: number, to: number) {
  try {
    return await scan(from, to);
  } catch (error) {
    if (!(error instanceof LogWindowNarrowed)) throw error;
    return await scan(from, to);
  }
}

/** How much of the day's log range is behind us, 0 to 1. */
function coverage(startBlock: number, coveredFrom: number, head: number): number {
  const span = Math.max(1, head - startBlock);
  return Math.min(1, Math.max(0, (head - coveredFrom + 1) / span));
}

/**
 * The widest range worth asking for in one pass.
 *
 * On the public node that is twelve 200-block windows, and the day gets
 * covered over several passes. On an endpoint that serves tens of thousands of
 * blocks at once there is nothing to slice — the whole day is one request, so
 * take it in one go and skip the walk-back entirely.
 */
function sliceFrom(to: number, floor: number): number {
  const window = currentLogWindow();
  const span = window >= 10_000 ? window : MAX_WINDOWS * WINDOW;
  return Math.max(floor, to - span + 1);
}

/* -------------------------------------------------------------------- seed */

async function buildSeed(day: number): Promise<Seed> {
  const startBlock = await blockAtSecond(day * 86_400);
  const atBlock = Number(toBigInt((await blockNumber()).replace(/^0x/, "")));

  const mines = await readMinesWindow(day * 86_400);
  const spins = new Map<string, number>();
  const spinRon = new Map<string, number>();
  const aor = new Map<string, AorPlay>();
  const buys = new Map<string, DayBuy>();
  const monkeBuys = new Map<string, number>();
  const training = new Map<string, number>();
  const tokenBuys = new Map<string, DayBuy>();
  const races = new Map<string, RacePlay>();

  /**
   * Log scanning is the expensive half and the first thing a stingy node
   * refuses. Losing it costs six quests; losing the whole board costs
   * eighteen, so it is allowed to fail on its own.
   *
   * Newest slice first, then back toward midnight for as long as the budget
   * allows. Taking only one slice was the old behaviour and it showed: on an
   * endpoint serving 200 blocks a request a slice is 2,400 blocks, so by
   * mid-afternoon a fresh seed held about seven per cent of the day — and
   * since every instance starts from the seed, and the seed is rebuilt every
   * five minutes, the walk-back kept starting over. Players watched "reading
   * today's history · 7%" sit on a quest they had already finished.
   *
   * This is the one place worth spending time: it runs once per seed, shared
   * by everyone, rather than once per visitor.
   */
  let coveredFrom = atBlock + 1;
  const until = Date.now() + SEED_SCAN_BUDGET_MS;
  try {
    let cursor = atBlock;
    do {
      const slice = await scanSlice(cursor, startBlock);
      collect(slice.spinLogs, slice.aorLogs, spins, spinRon, aor);
      await collectBuys(slice.swapLogs, buys);
      await collectMonkeBuys(slice.monkeLogs, monkeBuys);
      collectTraining(slice.trainLogs, training);
      await collectTokenBuys(slice.tokenLogs, tokenBuys);
      collectRaces(slice.raceLogs, slice.raceSettleLogs, races);
      coveredFrom = slice.from;
      cursor = slice.from - 1;
    } while (coveredFrom > startBlock && Date.now() < until);
  } catch {
    // Whatever slices landed before the failure are kept; the cursor says how
    // far back that reached, and later passes carry on from there.
  }

  return {
    atBlock,
    coveredFrom,
    startBlock,
    rounds: mines.rounds,
    minesLatest: mines.latest,
    minesTruncated: mines.truncated,
    // Still missing while any of the day sits behind the covered window — the
    // remaining slices land over the next few passes.
    logsMissing: coveredFrom > startBlock,
    spins: [...spins.entries()],
    spinRon: [...spinRon.entries()],
    aor: [...aor.entries()].map(([k, v]) => [
      k,
      { plays: v.plays, labels: [...v.labels], ronkeSpent: v.ronkeSpent },
    ]),
    buys: [...buys.entries()],
    monkeBuys: [...monkeBuys.entries()],
    training: [...training.entries()],
    tokenBuys: [...tokenBuys.entries()],
    races: [...races.entries()].map(([k, v]) => [
      k,
      { races: v.races, wins: v.wins, markets: [...v.markets] },
    ]),
  };
}

/** The writer's copy of the day, in the shape hydrate() already understands. */
interface Handover extends Seed {
  floorRon: number;
  sales: Sale[];
  at: number;
}

function handover(current: Internal): Handover {
  return {
    atBlock: current.logBlock,
    coveredFrom: current.coveredFrom,
    startBlock: current.startBlock,
    rounds: current.rounds,
    // Defensive: a day that failed to read has no cursors, and the writer
    // publishing is not worth throwing over.
    minesLatest: [...(current.minesCursor?.entries() ?? [])],
    minesTruncated: false,
    logsMissing: current.logsMissing,
    spins: [...current.spins.entries()],
    spinRon: [...current.spinRon.entries()],
    aor: [...current.aor.entries()].map(([k, v]) => [
      k,
      { plays: v.plays, labels: [...v.labels], ronkeSpent: v.ronkeSpent },
    ]),
    buys: [...current.buys.entries()],
    monkeBuys: [...current.monkeBuys.entries()],
    training: [...current.training.entries()],
    tokenBuys: [...current.tokenBuys.entries()],
    races: [...current.races.entries()].map(([k, v]) => [
      k,
      { races: v.races, wins: v.wins, markets: [...v.markets] },
    ]),
    floorRon: current.floorRon,
    sales: current.sales,
    at: current.at,
  };
}

function cachedSeed(day: number): Promise<Seed> {
  return unstable_cache(() => buildSeed(day), ["ronke-quest-seed", String(day)], {
    revalidate: SEED_TTL_S,
    tags: [`ronke-quest-day-${day}`],
  })();
}

/* ------------------------------------------------------------------- state */

interface Internal extends TodayState {
  logBlock: number;
  coveredFrom: number;
  minesCursor: Map<string, number>;
}

let state: Internal | null = null;

function hydrate(day: number, seed: Seed): Internal {
  const spins = new Map(seed.spins);
  const spinRon = new Map(seed.spinRon);
  const aor = new Map<string, AorPlay>(
    seed.aor.map(([k, v]) => [k, { plays: v.plays, labels: new Set(v.labels), ronkeSpent: v.ronkeSpent }])
  );

  // A seed cached by the build before buys existed has no buys on it, and a
  // board that throws on a stale cache entry is worse than one that fills in
  // on the next pass.
  const buys = new Map<string, DayBuy>((seed.buys ?? []).map(([k, v]) => [k, { ...v }]));
  // A seed cached before monke buys were read has none; the next pass fills it.
  const monkeBuys = new Map<string, number>(seed.monkeBuys ?? []);
  const training = new Map<string, number>(seed.training ?? []);
  const tokenBuys = new Map<string, DayBuy>((seed.tokenBuys ?? []).map(([k, v]) => [k, { ...v }]));
  // A seed cached before racing was read has none; the next pass fills it.
  const races = new Map<string, RacePlay>(
    (seed.races ?? []).map(([k, v]) => [
      k,
      { races: v.races, wins: v.wins, markets: new Set(v.markets) },
    ])
  );

  /**
   * Where the forward read picks up, per table.
   *
   * It has to be the counter the seed actually read, not the newest round it
   * found today: a table nobody has played today yields no rounds at all, and
   * a cursor guessed from that is either zero — re-reading the table's whole
   * history every pass — or, worse, silently set to wherever the table
   * happens to stand now, skipping every round played while the seed was
   * being built. A seed cached before the counters were recorded has none, so
   * those tables start from their oldest round today and the first pass
   * re-reads a little rather than skipping anything.
   */
  const minesCursor = new Map<string, number>(seed.minesLatest ?? []);
  for (const table of MINES_TABLES) {
    if (minesCursor.has(table.label)) continue;
    const ids = seed.rounds.filter((r) => r.table === table.label).map((r) => r.id);
    if (ids.length) minesCursor.set(table.label, Math.min(...ids) - 1);
  }

  return {
    day,
    at: Date.now(),
    races,
    startBlock: seed.startBlock,
    rounds: seed.rounds,
    spins,
    spinRon,
    aor,
    buys,
    monkeBuys,
    training,
    tokenBuys,
    floorRon: 0,
    sales: [],
    logsMissing: seed.logsMissing,
    logCoverage: coverage(seed.startBlock, seed.coveredFrom, seed.atBlock),
    error: null,
    logBlock: seed.atBlock,
    coveredFrom: seed.coveredFrom,
    minesCursor,
  };
}

/**
 * Reads the rounds a table has run since the last pass.
 *
 * Two rules, both learned the hard way. Ids are read oldest first, because a
 * backlog wider than one pass has to close from the bottom — reading the
 * newest slice each time leaves the middle unread forever. And the cursor
 * moves only across ids this pass actually decoded: a pass cut short by the
 * request timeout, or a chunk the node refused, used to leave the cursor
 * parked above rounds nobody ever read. Rounds are contiguous per player —
 * one sitting is one run of ids — so a dropped slice does not thin everyone's
 * day out evenly, it erases a handful of players completely.
 */
async function newRounds(current: Internal): Promise<MinesRound[]> {
  const counters = await multicall(
    MINES_TABLES.map((t) => ({ target: t.address, data: SELECTORS.gameCounter }))
  );

  const calls: { target: string; data: string; table: string; id: number }[] = [];
  const asked = new Map<string, number[]>();

  MINES_TABLES.forEach((table, i) => {
    const latest = toNumber(words(counters[i] ?? "0x")[0]);
    const known = current.minesCursor.get(table.label);
    // A table added after this day's seed was cached has no cursor. Falling
    // back to `latest` without storing it meant every pass treated the table
    // as fully read, so none of its rounds counted until the next day. Pin it
    // where it stands now (only on a real counter read) and read on from there.
    if (known === undefined) {
      if (counters[i]) current.minesCursor.set(table.label, latest);
      return;
    }
    const seen = known;
    if (latest <= seen) return;

    // Bounded so one pass cannot outgrow the request, but the cursor stays
    // put on whatever is left and the next pass carries on from there.
    const ids: number[] = [];
    for (let id = seen + 1; id <= Math.min(latest, seen + MAX_CATCHUP); id++) ids.push(id);
    asked.set(table.label, ids);

    for (const id of ids) {
      calls.push({
        target: table.address,
        data: callData(SELECTORS.games, padUint(id)),
        table: table.label,
        id,
      });
    }
  });

  /**
   * Ask again about anything still open.
   *
   * The cursor only ever moves forward, so a round was read exactly once —
   * whatever status it happened to hold at that moment. A Mines round settles
   * a moment after it is created, which is usually well inside the same pass,
   * so this went unnoticed. It stops being true the moment settling is slow:
   * when the house wallet ran dry, rounds sat open long enough for the cursor
   * to walk past them, and every one that settled afterwards stayed `open`
   * here for the rest of the day. Players who cashed out got no credit for it,
   * and `stepForward` already replaces by id precisely so a status can change
   * — nothing ever gave it the chance.
   *
   * Bounded, because a genuinely abandoned round stays open all day and would
   * otherwise be re-read on every pass until midnight.
   */
  const reopen = current.rounds.filter((round) => round.status === OPEN_STATUS);
  for (const round of reopen.slice(0, MAX_RECHECK)) {
    const table = MINES_TABLES.find((t) => t.label === round.table);
    if (!table) continue;
    calls.push({
      target: table.address,
      data: callData(SELECTORS.games, padUint(round.id)),
      table: round.table,
      id: round.id,
    });
  }

  if (calls.length === 0) return [];

  const results = await multicall(calls.map(({ target, data }) => ({ target, data })));
  const since = dayStart();
  const fresh: MinesRound[] = [];
  const decoded = new Map<string, Set<number>>();

  results.forEach((result, i) => {
    if (!result) return;
    const { table, id } = calls[i];
    const seenIds = decoded.get(table) ?? new Set<number>();
    seenIds.add(id);
    decoded.set(table, seenIds);

    const w = words(result);
    const player = toAddress(w[1]);
    // An empty row still counts as read — the cursor may pass it.
    if (/^0x0+$/.test(player)) return;
    const at = toNumber(w[0]);
    if (at < since) return;
    fresh.push({
      table,
      id,
      at,
      player,
      bet: fromWei(toBigInt(w[2])),
      status: toNumber(w[3]),
      payout: fromWei(toBigInt(w[4])),
    });
  });

  // Up to the first id that did not come back, and no further.
  for (const [table, ids] of asked) {
    const seenIds = decoded.get(table);
    if (!seenIds) continue;
    let cursor = current.minesCursor.get(table) ?? ids[0] - 1;
    for (const id of ids) {
      if (!seenIds.has(id)) break;
      cursor = id;
    }
    current.minesCursor.set(table, cursor);
  }

  return fresh;
}

/**
 * Floor and sales come from the marketplace, not the node, so they are
 * refreshed on their own and a failure there costs only the monke quest.
 */
async function refreshMarket(current: Internal) {
  try {
    const [floorRon, sales] = await Promise.all([
      fetchFloorRon(),
      fetchSales(current.day * 86_400),
    ]);
    // The floor is taken once a day and then held. Both the monke quest's
    // threshold and its points hang off it, and neither may move under
    // somebody halfway through buying — two wallets doing the same quest on
    // the same day have to be worth the same, whenever the scoring pass runs.
    // The day's state is dropped at rollover, so tomorrow takes a fresh one.
    if (floorRon > 0 && current.floorRon <= 0) current.floorRon = floorRon;
    current.sales = sales;
  } catch {
    // Leave the last good copy in place.
  }
}

async function stepForward(current: Internal) {
  const head = Number(toBigInt((await blockNumber()).replace(/^0x/, "")));

  const fresh = await newRounds(current);
  if (fresh.length) {
    // A round can come back with a changed status (open → cashed out), so
    // replace by id rather than append.
    const byId = new Map(current.rounds.map((r) => [`${r.table}-${r.id}`, r]));
    for (const round of fresh) byId.set(`${round.table}-${round.id}`, round);
    current.rounds = [...byId.values()].sort((a, b) => b.at - a.at);
  }

  try {
    // Forward to head first — new activity matters more than old.
    const {
      spinLogs, aorLogs, swapLogs, monkeLogs, trainLogs, tokenLogs, raceLogs, raceSettleLogs,
    } = await scanForward(
      current.logBlock + 1,
      head
    );
    collect(spinLogs, aorLogs, current.spins, current.spinRon, current.aor);
    await collectBuys(swapLogs, current.buys);
    await collectMonkeBuys(monkeLogs, current.monkeBuys);
    collectTraining(trainLogs, current.training);
    await collectTokenBuys(tokenLogs, current.tokenBuys);
    collectRaces(raceLogs, raceSettleLogs, current.races);
    current.logBlock = head;
    if (current.coveredFrom > head) current.coveredFrom = head + 1;

    // Then reclaim a slice of the day still behind us.
    if (current.coveredFrom > current.startBlock) {
      const older = await scanSlice(current.coveredFrom - 1, current.startBlock);
      collect(older.spinLogs, older.aorLogs, current.spins, current.spinRon, current.aor);
      await collectBuys(older.swapLogs, current.buys);
      await collectMonkeBuys(older.monkeLogs, current.monkeBuys);
      collectTraining(older.trainLogs, current.training);
      await collectTokenBuys(older.tokenLogs, current.tokenBuys);
      collectRaces(older.raceLogs, older.raceSettleLogs, current.races);
      current.coveredFrom = older.from;
    }

    current.logsMissing = current.coveredFrom > current.startBlock;
    current.logCoverage = coverage(current.startBlock, current.coveredFrom, head);
  } catch {
    current.logsMissing = true;
  }

  current.at = Date.now();
  current.error = null;
}

let inflight: Promise<void> | null = null;

/**
 * How stale the day may get before a plain request will go and read the chain
 * itself. The writer runs every minute, so this is only reached when the
 * writer has stopped — better a slow request than a board frozen at whatever
 * the last tick saw.
 */
const WRITER_GRACE_MS = 6 * 60_000;

/**
 * Whether this deployment is the one that publishes the day.
 *
 * There is no lock and no election. The day's state is written with a plain
 * overwrite, so exactly one deployment may hold the job, and two writers
 * would each lay their own partial read of the day over the other's.
 *
 * Unset, this falls back to the old rule — production on Vercel and nowhere
 * else — so a deploy that forgets the variable behaves exactly as it did
 * before, rather than quietly standing the writer down. That failure is the
 * dangerous one: from the outside it looks like a board that lost everyone's
 * progress, and nothing logs it.
 *
 * Set QUEST_WRITER=1 on the single deployment that should walk the chain, and
 * 0 everywhere else. Hand the job over in that order — off at the old writer
 * first, then on at the new one. A gap with no writer heals itself on the
 * next pass; an overlap with two does not.
 */
export function isWriter(): boolean {
  const flag = process.env.QUEST_WRITER?.trim();
  if (flag) return flag === "1" || flag === "true";
  return process.env.VERCEL_ENV === "production";
}

/**
 * The day as it stands.
 *
 * Who does the reading matters more than it looks. Every instance keeps its
 * own copy of the day, so when each of them walked the chain forward on its
 * own the same work was done over and over — a month of that was 787,000
 * invocations and 2,560 GB-hours, and all but a dollar of the bill was time
 * spent re-reading what another instance had already read.
 *
 * So the walking is now one job on a timer. Requests take what is there: a
 * warm copy, or the shared seed, and otherwise they wait for neither. They
 * only go to the chain themselves if the writer has been quiet for longer
 * than the grace, which is the difference between a slow board and a stuck one.
 *
 * `force` is the refresh button, and `work` is the writer saying it is its
 * turn.
 */
export async function getToday(force = false, work = false): Promise<TodayState> {
  const day = dayIndex();
  if (state && state.day !== day) state = null;

  const age = state ? Date.now() - state.at : Infinity;
  if (state && age < (force ? FLOOR_MS : TTL_MS)) return state;

  /**
   * Whoever has read the most of the day wins.
   *
   * A reader holding its own copy used to keep serving it for the whole
   * grace, even once the writer had published a better one — so an instance
   * that had managed a single slice of logs told its visitors the day was
   * nine per cent read while the writer had all of it, and every quest that
   * needs logs showed nothing. Take the published copy whenever it is the
   * fresher of the two, and fall back to our own only if the writer has
   * gone quiet.
   *
   * Reading that row is one query. Rebuilding the day, which is what a cold
   * instance used to do, measured forty-six seconds.
   */
  const saved = await readDayState<Handover>(day);
  if (saved && (!state || saved.at > state.at)) {
    state = hydrate(day, saved.state);
    state.floorRon = saved.state.floorRon ?? 0;
    state.sales = saved.state.sales ?? [];
    state.at = saved.state.at ?? saved.at;
    // A reader stops here. The writer carries on from it, which is the
    // point: each run of the job is a fresh instance, and without somewhere
    // to pick the day up it would walk the same logs again every minute.
    if (!work && Date.now() - saved.at < WRITER_GRACE_MS) return state;
  } else if (!work && state && age < WRITER_GRACE_MS) {
    return state;
  }

  inflight =
    inflight ??
    (async () => {
      if (!state) {
        state = hydrate(day, await cachedSeed(day));
        await refreshMarket(state);
        return;
      }
      await stepForward(state);
      await refreshMarket(state);
    })()
      .then(async () => {
        /**
         * Only the writer publishes, and only the real one.
         *
         * Everything that runs this code shares a database — a preview build,
         * and a developer's machine with the production URL in a file. Either
         * could otherwise hand its own half-read copy of the day to every
         * visitor of the live site, and a copy read from the public node, a
         * few minutes behind, looks exactly like a board that lost everyone's
         * progress.
         */
        // Nothing read means nothing worth handing on: publishing an empty
        // day would tell every reader the board is empty.
        if (work && state && state.at > 0 && isWriter()) {
          await writeDayState(day, handover(state));
        }
      })
      .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      // Never advance a cursor on failure — the next attempt re-reads the same
      // range rather than skipping it.
      if (state) state.error = message;
      else throw error;
    });

  try {
    await inflight;
  } catch (error) {
    return {
      day,
      at: 0,
      startBlock: 0,
      rounds: [],
      spins: new Map(),
      races: new Map(),
      aor: new Map(),
      spinRon: new Map(),
      monkeBuys: new Map(),
      training: new Map(),
      tokenBuys: new Map(),
      buys: new Map(),
      floorRon: 0,
      sales: [],
      logsMissing: true,
      logCoverage: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    inflight = null;
  }

  return state!;
}

/* ------------------------------------------------------------- leaderboard */

export interface BoardEntry {
  address: string;
  points: number;
  done: number;
  bonus: number;
  streak: number;
  actions: number;
}

/** Everyone the chain has seen do something today, busiest first. */
function activeToday(today: TodayState): string[] {
  const actions = new Map<string, number>();
  const bump = (address: string, by = 1) => {
    const key = address.toLowerCase();
    actions.set(key, (actions.get(key) ?? 0) + by);
  };

  for (const round of today.rounds) bump(round.player);
  for (const [address, count] of today.spins) bump(address, count);
  for (const [address, play] of today.aor) bump(address, play.plays);
  for (const sale of today.sales) bump(sale.buyer);
  for (const [address] of today.buys) bump(address);
  // Racing is activity too: a wallet whose whole day was races used to be
  // invisible here, so it was never a scoring candidate and its race quests
  // were never written to the season record.
  for (const [address, play] of today.races) bump(address, play.races);

  return [...actions.entries()].sort((a, b) => b[1] - a[1]).map(([address]) => address);
}

/**
 * The day's standings, in points.
 *
 * Scoring a wallet costs two multicalls, so this is deliberately bounded: only
 * wallets the chain has seen act today are candidates, ranked by how busy they
 * were, and only the busiest are scored. That keeps a rebuild at about fifty
 * requests — affordable once every few minutes behind the shared cache, and
 * ruinous if it ran per visitor, which is why it is cached rather than live.
 *
 * "Today's" is doing real work in the name: a wallet that did nothing today
 * is not ranked, even though holding quests would score it something.
 */
const LEADERBOARD_TTL_MS = 180_000;
const SCORE_AT_MOST = 60;

let cached: { day: number; at: number; rows: BoardEntry[] } | null = null;
let building: Promise<BoardEntry[]> | null = null;

async function scoreWallets(today: TodayState, day: number): Promise<BoardEntry[]> {
  // Everyone the chain saw act today, plus anyone who swept yesterday: their
  // run is on the line and it should not depend on them opening the page.
  const [yesterdaySweepers, social, snapshots, featured, quota] = await Promise.all([
    sweptOn(day - 1),
    socialVerifiedOn(day),
    readPools(),
    readFeatured(day),
    // Same number the page drew with, or the ranking is against other boards.
    readQuota(seasonAt(day * 86_400 + 86_399).number),
  ]);

  /**
   * The same pool the player's own board was drawn from.
   *
   * Not a detail: the draw walks a weighted stream and redraws against a
   * points budget, so one edited quest in the admin panel moves the whole
   * board for most wallets. Scoring here against the committed default while
   * the page shows the live pool ranks people on five quests they were never
   * given — and since this is what writes the season record, the reward split
   * inherits it.
   */
  const pool = poolOnDay(day, snapshots);

  const candidates = [
    ...new Set([...activeToday(today).slice(0, SCORE_AT_MOST), ...yesterdaySweepers]),
  ];

  const streaks = await priorSweepStreaks(candidates, day);
  // What each of them has actually been handed this season, for a quota that
  // has been changed mid-season. One pass for all of them, before the scoring
  // fans out — it keeps the draw's caches warm instead of emptying them once
  // per wallet.
  const line = givenBefore(quota);
  const given = line === null ? null : bigDaysGivenMany(candidates, line, snapshots);

  const rows = await Promise.all(
    candidates.map(async (address) => {
      try {
        const stats = await readDaily(
          address,
          today.rounds,
          today.startBlock,
          today.spins,
          today.aor,
          today.spinRon,
          today.sales,
          social,
          today.buys,
          today.monkeBuys,
          today.training,
          today.tokenBuys,
          today.races
        );
        // Each wallet is scored against its own five, not a shared set.
        const score = scoreDay(
          stats,
          day,
          { floorRon: today.floorRon, priorStreak: streaks.get(address) ?? 0 },
          address,
          pool,
          featured,
          quota,
          given?.get(address.toLowerCase())
        );
        return {
          address,
          points: score.total,
          done: score.done,
          bonus: score.bonus,
          streak: score.streak,
          actions: score.done,
          // Kept for the record, not for the board — stripped before this
          // goes out as the day's leaderboard.
          quests: questResults(score),
        };
      } catch {
        return null;
      }
    })
  );

  const scored = rows.filter(
    (row): row is NonNullable<(typeof rows)[number]> => row !== null && row.points > 0
  );

  // The season is the sum of its days, and a day is only knowable while it is
  // today — so every rebuild writes what it just worked out.
  await recordMany(day, scored);

  // The detail went to the store; the board only needs the totals.
  return scored
    .map((row): BoardEntry => ({
      address: row.address,
      points: row.points,
      done: row.done,
      bonus: row.bonus,
      streak: row.streak,
      actions: row.actions,
    }))
    .sort((a, b) => b.points - a.points || b.done - a.done)
    .slice(0, 15);
}

/**
 * Standings, without making the page wait for them.
 *
 * Scoring sixty wallets is a hundred-odd chain reads and takes a good few
 * seconds. Blocking the board on that means the five quests — the actual point
 * of the page — sit behind a spinner for the first visitor of every window.
 * So a stale or absent leaderboard is served immediately and the rebuild runs
 * behind it; the page polls anyway, and picks it up on the next pass.
 */
export function getLeaderboard(today: TodayState, work = false): BoardEntry[] {
  const day = dayIndex();
  const fresh = cached?.day === day && Date.now() - cached.at < LEADERBOARD_TTL_MS;

  // Scoring sixty wallets is a hundred-odd chain reads. Only the writer starts
  // one; a reader serves the rows it has, which is what it did anyway while
  // the rebuild ran behind it.
  if (!fresh && !building && work) {
    building = scoreWallets(today, day)
      .then((rows) => {
        cached = { day, at: Date.now(), rows };
        return rows;
      })
      .catch(() => cached?.rows ?? [])
      .finally(() => {
        building = null;
      });
  }

  return cached?.day === day ? cached.rows : [];
}

/**
 * Scoring, waited for.
 *
 * getLeaderboard hands back what it has and rebuilds behind the response,
 * which is right for a page that polls. It is wrong for a job: the job
 * returns, the instance is frozen, and the pass writing everyone's day never
 * finishes. The writer waits.
 */
export async function settleLeaderboard(today: TodayState): Promise<BoardEntry[]> {
  getLeaderboard(today, true);
  if (building) return building;
  return cached?.day === dayIndex() ? cached.rows : [];
}
