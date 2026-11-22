/**
 * Daily quests.
 *
 * Five quests a day, drawn by a seed made of the date and the wallet: a board
 * is that wallet's own, nobody can reroll for an easier set, and anyone
 * holding the same day, wallet and pool can reproduce it exactly. A new set
 * lands at midnight UTC.
 *
 * All three inputs matter. The draw walks a weighted stream and redraws
 * against a points budget, so a pool with one quest edited is a different
 * pool: it moves the board for most wallets, not just the ones that would
 * have drawn the edited quest. Anything that scores a wallet has to do it
 * against the pool that wallet was actually shown.
 *
 * The draw is 3 core + 2 bonus rather than 5 at random, so every day has an
 * approachable spine: a player with an empty wallet can always finish most of
 * the board, and the bonus slots are where the real commitments live.
 */

import { TOKENS } from "./contracts";
import { metric as metricFor, readMetric } from "@/lib/quests/metrics";
import { seasonAt, seasonDays } from "@/lib/quests/season";

export const DAY_SECONDS = 86_400;
export const QUESTS_PER_DAY = 5;

/**
 * Points track what a quest costs, on a square root so they separate clearly
 * without letting money buy the board: roughly 50 + 55*sqrt(RON), rounded to
 * 25, with a premium where skill, luck or scarcity is involved. Three RON of
 * coinflips and a hundred RON of $RONKESTR were within 40% of each other
 * before; the gap is now nearer four times, for thirty-seven times the outlay.
 */

/** What a token buy has to be worth to count. Keeps a one-RON tap off the board. */
export const MIN_BUY_RON = 100;
/**
 * The same, for Ronka. Lower on purpose: it is a younger token and the quest
 * is meant to be reachable rather than a second hundred-RON ask on a board
 * that may already carry one.
 */
export const MIN_BUY_RON_RONKA = 50;
/**
 * The bar a monke purchase has to clear to count at all, against the live
 * floor rather than a fixed number, because the floor moves.
 *
 * Set far below anything really listed, and that is the whole intent. A bar
 * is a cliff — a RON either side of it is the difference between everything
 * and nothing — so it belongs somewhere no honest buyer will ever land. It
 * exists only so a monke passed between two wallets for dust cannot tick off
 * a big-ticket quest and collect the clean sweep behind it. Above it, what a
 * purchase pays slides with what it cost.
 */
export const MIN_BUY_FLOOR_SHARE = 0.1;

/**
 * What a normal purchase costs, as a share of the floor. Used only to say
 * what the quest is worth before anybody has bought anything — once they
 * have, the number on the card is what they actually earned.
 */
export const TYPICAL_BUY_SHARE = 0.8;
/** What the Fortune machine charges for the pull worth doing. */
export const MIN_SPIN_RON = 80;

/**
 * The ladder itself, so a quest priced against a moving cost is priced by the
 * same rule as every hand-set number on the board rather than by guesswork.
 */
export function pointsForRon(ron: number): number {
  return Math.max(25, Math.round((50 + 55 * Math.sqrt(Math.max(0, ron))) / 25) * 25);
}

/**
 * How far a moving price may carry a quest's points from the fixed number the
 * draw budgets against. The draw cannot know the floor — it has to stay a pure
 * function of the day and the wallet, or the board would reshuffle every time
 * the marketplace moved — so the two are kept within sight of each other.
 */
export const DYNAMIC_POINTS_BAND = 0.4;

/**
 * What a social post has to contain to count.
 *
 * Plain strings rather than patterns, matched case-insensitively: they are
 * shown to the player word for word, so the ask and the check are the same
 * text and cannot drift apart.
 */
export interface SocialAsk {
  /** Every one of these. This is what keeps a post on the Ronkeverse. */
  all: string[];
  /** And at least one of these, which is what makes it about today's ask. */
  any: string[];
}

/**
 * Ronke Vote runs in seasons — a week or two a month — and the rest of the
 * time the site closes voting. There is no on-chain signal for it: the
 * contract still accepts a vote when the front-end says closed, so the gate
 * has to live here.
 *
 * Add a window when a voting season is announced and the vote quests rejoin
 * the pool for exactly those days. Leave it empty and they never appear.
 * Dates are inclusive-from, exclusive-to, in UTC.
 */
export const VOTE_SEASONS: { from: string; to: string }[] = [
  // { from: "2026-09-01", to: "2026-09-15" },
];

/** Whether a vote season covers a given day index. */
export function voteOpenOn(day: number): boolean {
  const at = day * DAY_SECONDS;
  return VOTE_SEASONS.some(
    ({ from, to }) => at >= Date.parse(`${from}T00:00:00Z`) / 1000 && at < Date.parse(`${to}T00:00:00Z`) / 1000
  );
}

export type QuestGame =
  | "casino"
  | "gacha"
  | "vote"
  | "ronkeverse"
  | "age-of-ronke"
  | "horske"
  | "social";

/**
 * What a quest actually costs to do. Points follow this, so a quest that asks
 * for a monke off the floor is never worth the same as posting on X.
 */
export type CostTier = "free" | "tokens" | "ron" | "big";

export const COST_LABELS: Record<CostTier, string> = {
  free: "Free",
  tokens: "A few tokens",
  ron: "Costs RON",
  big: "Big ticket",
};

/** Clearing all five in a day pays this on top. */
export const ALL_DONE_BONUS = 400;

/**
 * Coming back day after day multiplies that bonus. A quarter more for each
 * consecutive sweep, capped at triple — enough that a run is worth protecting,
 * bounded so an early starter cannot become uncatchable.
 *
 * Only the sweep bonus scales. Quest points stay what they cost, so a streak
 * rewards showing up rather than quietly repricing the board.
 */
export const STREAK_STEP = 0.25;
export const STREAK_CAP = 3;

export function streakMultiplier(streak: number): number {
  if (streak <= 1) return 1;
  return Math.min(STREAK_CAP, 1 + STREAK_STEP * (streak - 1));
}

export const GAME_LABELS: Record<QuestGame, string> = {
  casino: "Ronke Casino",
  gacha: "Fortune Spin",
  vote: "Ronke Vote",
  ronkeverse: "Ronkeverse",
  "age-of-ronke": "Age of Ronke",
  horske: "Horske Races",
  social: "Out in the world",
};

/** Where each quest sends you, and the art that fronts it. */
export const GAME_LINKS: Record<QuestGame, string> = {
  casino: "https://games.ronkeverse.com",
  gacha:
    "https://marketplace.roninchain.com/fortune-spin?packAddress=0x7962c19767f10df016f1f7154b5fe286e502e023",
  vote: "https://ronke-vote.netlify.app",
  ronkeverse: "https://marketplace.roninchain.com/collections/ronkeverse",
  "age-of-ronke": "https://0x-pewpew.com/lenta/#f9home",
  // The races, not the casino lobby: landing a click away from what the
  // quest asked for reads as broken even when the scoring is right.
  horske: "https://games.ronkeverse.com/horske",
  social: "https://x.com/RonkeOnRon",
};

/**
 * Where a quest sends you when the game's front door is not the right door.
 * Katana's swap for a token buy, the Mines table rather than the casino
 * lobby — a quest that lands you a click away from what it asked for reads as
 * broken even when the scoring is right.
 */
export const LINKS = {
  coinflip: "https://games.ronkeverse.com",
  mines: "https://games.ronkeverse.com/mines",
  /**
   * Katana folded into Ronin Wallet, and the new swap cannot be deep-linked:
   * tokenInId and tokenOutId are the only parameters it reads, they do not
   * resolve a token address, and the page renders identically with no
   * parameters at all. So it opens plain and the card carries the address to
   * paste — searching by address finds the token immediately.
   */
  buyRonke: "https://wallet.roninchain.com/app/swap",
  /**
   * $RONKESTR goes somewhere else entirely. Its flat 10% tax breaks a swap at
   * default slippage, and slippage is not a URL parameter either — it lives in
   * the wallet's own settings. The strategy page has a trade button and states
   * the tax on screen, which is the part people were missing.
   */
  buyRonkestr: `https://roninstrategy.fun/strategy/${TOKENS.RONKESTR}`,
  // Straight to the coin on the launchpad, rather than a swap screen that
  // cannot find it by name.
  buyRonka: `https://ronkeverse.fun/?stack=v41&coin=${TOKENS.RONKA}`,
} as const;

export const GAME_ART: Record<QuestGame, string> = {
  casino: "/ronkemines.png",
  gacha: "/casino-card.webp",
  vote: "/vote-card.webp",
  ronkeverse: "/ronkeverse.png",
  "age-of-ronke": "/age-of-ronke-poster.jpg",
  // Composed from the racing game's own sprites: the Ronkeverse track
  // background with three of the jockey sheets laid over the dirt, cut to the
  // same 1100x432 as the other banner cards. Sources live in the casino
  // frontend at public/horske/.
  horske: "/quests/horske.webp",
  social: "/ronke-logo.webp",
};

/** Today's numbers for one wallet. Everything resets at midnight UTC. */
export interface DailyStats {
  flips: number;
  flipWins: number;
  minesRounds: number;
  minesCashouts: number;
  minesTables: number;
  minesStakedRon: number;
  votes: number;
  citizens: number;
  monkes: number;
  barracks: number;
  trophies: number;
  /** What today's token gains are worth in RON, priced off the Katana pools.
   *  Denominating in RON is the point: a token minimum drifts as price moves,
   *  a RON minimum does not. */
  ronkeRon: number;
  ronkestrRon: number;
  /** RON spent buying $RONKA today. */
  ronkaRon: number;
  /** Pulls on the Fortune Spin machine today, and what they cost. */
  spins: number;
  spinRon: number;
  /** RON paid for Ronkeverse monkes today, from the marketplace's own record. */
  monkeRon: number;
  /** Age of Ronke — the play contract names the game, so each has its own quest. */
  aorPlays: number;
  aorPaidPlays: number;
  aorBlocks: number;
  aorPinball: number;
  aorHighStakes: number;
  /** Units sent to train in a barracks today. */
  unitsTrained: number;
  /** Horske — races entered today, across every market. */
  races: number;
  /** Races finished in first place. */
  raceWins: number;
  /** How many different race markets were played — the "two stables" quest. */
  raceMarkets: number;
  /** A post about the Ronkeverse, verified against X today. */
  socialVerified: boolean;
  /** Held every monke they woke up with, and woke up with at least one. */
  heldTheLine: boolean;
  /** The same, for barracks. */
  heldBarracks: boolean;
}

export const EMPTY_DAILY: DailyStats = {
  flips: 0,
  flipWins: 0,
  minesRounds: 0,
  minesCashouts: 0,
  minesTables: 0,
  minesStakedRon: 0,
  votes: 0,
  citizens: 0,
  monkes: 0,
  barracks: 0,
  trophies: 0,
  ronkeRon: 0,
  ronkestrRon: 0,
  ronkaRon: 0,
  spins: 0,
  spinRon: 0,
  monkeRon: 0,
  aorPlays: 0,
  aorPaidPlays: 0,
  aorBlocks: 0,
  aorPinball: 0,
  aorHighStakes: 0,
  unitsTrained: 0,
  races: 0,
  raceWins: 0,
  raceMarkets: 0,
  socialVerified: false,
  heldTheLine: false,
  heldBarracks: false,
};

export interface QuestDef {
  id: string;
  title: string;
  /** One line, written as an instruction. This is the whole explanation. */
  task: string;
  game: QuestGame;
  tier: "core" | "bonus";
  /** Quests sharing a group measure the same thing — only one is drawn a day,
   *  so the board never spends two of its five slots on the same action. */
  group: string;
  target: number;
  points: number;
  /** Roughly what it costs to do — drives the points, and shown on the card so
   *  the weighting is legible rather than arbitrary. */
  cost: CostTier;
  /** A warning the player needs before they try, not after it fails. */
  note?: string;
  /**
   * A contract address the quest needs pasted somewhere. Shown in full with a
   * copy button — a shortened address is unusable for the one thing it is for.
   */
  copy?: string;
  copyLabel?: string;
  /**
   * Threshold and points track the monke floor rather than sitting still: a
   * monke has to cost near what a monke costs, and be worth near what that
   * costs. Read once a day and held — see pointsFor and targetFor.
   */
  floorLinked?: boolean;
  /**
   * Retired quests stay in the pool so past days still score, and are never
   * drawn again. Removing one outright would silently rewrite history.
   */
  retired?: boolean;
  /**
   * How much more or less often to offer this quest than the others sharing
   * its slot. 1 is even with them, 2 is twice as likely to be reached for,
   * 0.5 half. It changes which quests are proposed and nothing else — every
   * board still has to land in budget, so this cannot be used to make a day
   * worth more or less than any other.
   */
  weight?: number;
  /** Social quests only: what the post actually has to say. */
  ask?: SocialAsk;
  /**
   * What it pays follows what was spent, through the same ladder as every
   * other quest, rather than being fixed. A card for one of these shows no
   * target and no meter: there is no bar to fill, only more or less of it.
   */
  scaled?: boolean;
  /** Overrides the game's default link when the quest needs a specific door. */
  link?: string;
  /** Overrides the game's art when a quest has its own. */
  art?: string;
  /** What the progress meter counts, for quests asking for more than one.
   *  Without it "1 / 2" leaves the player guessing whether it means rounds,
   *  tables or tokens. */
  unit?: string;
  /**
   * Which reading answers it, by name — see lib/quests/metrics.ts. A name
   * rather than a function is what lets a quest be stored, edited and added
   * without a deploy.
   */
  metric: string;
}

/**
 * Read from event logs rather than a balance, so it is still catching up
 * early in the day. Inherited from the metric, because that is where it is
 * true — a quest cannot get it wrong by forgetting to say so.
 */
export const needsLogs = (quest: QuestDef): boolean =>
  Boolean(metricFor(quest.metric)?.needsLogs);

/** What this quest asks for today. The floor moves; most targets do not. */
export function targetFor(quest: QuestDef, context: QuestContext = {}): number {
  if (quest.floorLinked && context.floorRon) {
    return Math.max(1, Math.round(context.floorRon * MIN_BUY_FLOOR_SHARE));
  }
  return quest.target;
}

/**
 * The quests the code ships with. This is the starting pool and the fallback:
 * an admin's edits are a dated snapshot laid over it, and with no database
 * this is the whole board.
 */
export const BASE_POOL: QuestDef[] = [
  // ---- free: costs nothing but showing up ----
  {
    id: "social.shout",
    title: "Spread the word",
    task: "Post about Ronke Quest on X, tagging @RonkeOnRon",
    // The 280 is not pedantry: X hands the free endpoints only that much of a
    // long post, so a tag below the cut cannot be seen from here.
    note: "Your own words — the sign-up post does not count, and on a long post the tag has to be in the first 280 characters",
    ask: {
      all: ["@RonkeOnRon"],
      any: ["Ronke Quest", "Ronkeverse", "$RONKE"],
    },
    game: "social",
    tier: "core",
    group: "social",
    cost: "free",
    target: 1,
    points: 50,
    metric: "socialVerified",
  },
  {
    id: "hold.line",
    title: "Diamond hands",
    task: "Do not sell a single monke today",
    game: "ronkeverse",
    tier: "core",
    group: "hold",
    cost: "free",
    target: 1,
    points: 50,
    metric: "heldTheLine",
  },
  {
    id: "vote.cast",
    title: "Have your say",
    task: "Cast a vote",
    game: "vote",
    tier: "core",
    group: "vote",
    cost: "free",
    target: 1,
    points: 75,
    metric: "votes",
  },

  // ---- a few tokens: Genka's games and a single round at the casino ----
  {
    id: "aor.pinball",
    title: "Tilt the table",
    // The game reports a free trial as its own kind of play, not as pinball,
    // so a trial round cannot count however it is worded — and players were
    // playing one, seeing nothing, and asking why. Say so on the card.
    task: "Play a paid round of Ronke Pinball",
    note: "The free trial game does not count — it has to be a paid round",
    game: "age-of-ronke",
    tier: "core",
    group: "aor-pinball",
    cost: "tokens",
    target: 1,
    points: 75,
    metric: "aorPinball",
  },
  {
    id: "flip.one",
    art: "/quests/coinflip.webp",
    title: "Call it in the air",
    task: "Flip a coin",
    game: "casino",
    tier: "core",
    group: "flips",
    cost: "tokens",
    link: LINKS.coinflip,
    target: 1,
    points: 100,
    metric: "flips",
  },
  {
    id: "mines.one",
    title: "Into the minefield",
    task: "Play a round of Mines",
    game: "casino",
    tier: "core",
    group: "mines-rounds",
    cost: "tokens",
    link: LINKS.mines,
    target: 1,
    points: 100,
    metric: "minesRounds",
  },
  {
    id: "aor.blocks",
    title: "Stack the blocks",
    // Same as pinball: a free trial is reported as a trial, not as a round of
    // this game, so it cannot count.
    task: "Play a paid round of Ronke Blocks",
    note: "The free trial game does not count — it has to be a paid round",
    game: "age-of-ronke",
    tier: "core",
    group: "aor-blocks",
    cost: "tokens",
    art: "/quests/tetris.webp",
    target: 1,
    points: 100,
    metric: "aorBlocks",
  },
  {
    id: "mines.cashout",
    title: "Get out clean",
    task: "Cash out of Mines before you hit one",
    game: "casino",
    tier: "core",
    group: "cash-out",
    cost: "tokens",
    link: LINKS.mines,
    target: 1,
    points: 150,
    metric: "minesCashouts",
  },
  {
    id: "flip.win",
    art: "/quests/coinflip.webp",
    title: "Called it right",
    task: "Win a coinflip",
    game: "casino",
    tier: "core",
    group: "flip-wins",
    cost: "tokens",
    link: LINKS.coinflip,
    target: 1,
    points: 150,
    metric: "flipWins",
  },
  {
    id: "flip.three",
    art: "/quests/coinflip.webp",
    title: "Best of three",
    task: "Flip three coins",
    game: "casino",
    tier: "core",
    group: "flips",
    cost: "tokens",
    link: LINKS.coinflip,
    target: 3,
    unit: "flips",
    points: 175,
    metric: "flips",
  },
  {
    id: "mines.three",
    title: "Clear the field",
    task: "Play three rounds of Mines",
    game: "casino",
    tier: "core",
    group: "mines-rounds",
    cost: "tokens",
    link: LINKS.mines,
    target: 3,
    unit: "rounds",
    points: 175,
    metric: "minesRounds",
  },
  {
    id: "mines.tables",
    title: "Table hopper",
    task: "Play Mines with two different tokens",
    game: "casino",
    tier: "core",
    group: "tables",
    cost: "tokens",
    link: LINKS.mines,
    target: 2,
    unit: "tokens",
    points: 175,
    metric: "minesTables",
  },

  // ---- costs RON: a real, unrefundable outlay ----
  {
    id: "aor.highstakes",
    title: "Nice",
    task: "Play Ronke Blocks at the 69 stake",
    game: "age-of-ronke",
    tier: "core",
    group: "aor-blocks",
    cost: "tokens",
    art: "/quests/tetris.webp",
    target: 1,
    points: 125,
    metric: "aorHighStakes",
  },
  {
    id: "token.ronke",
    title: "Stack the blue",
    task: `Buy at least ${MIN_BUY_RON} RON of $RONKE`,
    note: "Wallet Swap will not find $RONKE by name — paste the contract",
    copy: TOKENS.RONKE,
    copyLabel: "$RONKE contract",
    game: "ronkeverse",
    tier: "bonus",
    group: "tokens",
    cost: "ron",
    link: LINKS.buyRonke,
    target: MIN_BUY_RON,
    unit: "RON",
    points: 600,
    metric: "ronkeRon",
  },
  {
    id: "mines.stake",
    title: "On the line",
    task: "Bet 10 RON on Mines",
    game: "casino",
    tier: "bonus",
    group: "stake",
    cost: "ron",
    link: LINKS.mines,
    target: 10,
    unit: "RON",
    points: 225,
    metric: "minesStakedRon",
  },
  {
    id: "token.ronkestr",
    title: "Feed the machine",
    task: `Buy at least ${MIN_BUY_RON} RON of $RONKESTR`,
    note: "Flat 10% tax — raise slippage past 10%, or the swap reverts",
    copy: TOKENS.RONKESTR,
    copyLabel: "$RONKESTR contract",
    game: "ronkeverse",
    tier: "bonus",
    group: "tokens",
    cost: "ron",
    link: LINKS.buyRonkestr,
    target: MIN_BUY_RON,
    unit: "RON",
    points: 650,
    metric: "ronkestrRon",
  },
  {
    id: "gacha.spin",
    title: "Pull the lever",
    task: `Spend ${MIN_SPIN_RON} RON on the Fortune machine`,
    game: "gacha",
    tier: "bonus",
    group: "spin",
    cost: "ron",
    target: MIN_SPIN_RON,
    unit: "RON",
    points: 500,
    metric: "spinRon",
  },
  {
    id: "barracks.take",
    title: "Take a barracks",
    // What counts is the NFT arriving, not a raid going well — a raid that
    // pays out loot and no barracks is a raid this quest cannot see.
    //
    // It said "train a unit in the barracks" for a day, on the strength of a
    // guess in chat. The chain disagrees: a player who trained a unit and
    // asked why the quest had not moved held sixty-one barracks at midnight
    // and sixty-one when they asked. Training one does not mint one. Until
    // somebody who knows the game says what does, this describes the outcome
    // it actually measures rather than an action it cannot see.
    task: "Mint or train a unit in the barracks",
    note: "Counts as soon as it lands or training starts — nothing to submit",
    game: "age-of-ronke",
    tier: "bonus",
    group: "barracks",
    cost: "ron",
    target: 1,
    points: 400,
    metric: "barracks",
  },
  {
    id: "barracks.train",
    title: "Train a unit",
    // The action players kept trying to get credit for. It spends $RONKE
    // against a barracks they already hold, so it is nothing like acquiring
    // one and deserves its own quest rather than a looser reading of that one.
    task: "Train a unit in one of your barracks",
    note: "Counts when training starts — no need to wait for it to finish",
    game: "age-of-ronke",
    tier: "core",
    // Same group as barracks.take on purpose: that quest now counts training
    // too, so drawing both would hand a player two quests for one action.
    group: "barracks",
    cost: "tokens",
    target: 1,
    points: 150,
    metric: "unitsTrained",
  },
  {
    id: "token.ronka",
    title: "Back the new money",
    task: `Buy at least ${MIN_BUY_RON_RONKA} RON of $RONKA`,
    // The link lands on the coin, so the contract is the fallback for anyone
    // buying somewhere else rather than the main instruction.
    note: "Opens Ronkeverse.fun on $RONKA — buying elsewhere, paste the contract",
    copy: TOKENS.RONKA,
    copyLabel: "$RONKA contract",
    game: "ronkeverse",
    tier: "bonus",
    // Same group as the other two token buys: one buy quest on a board is an
    // ask, three is a shopping list.
    group: "tokens",
    cost: "ron",
    art: "/quests/ronka.webp",
    link: LINKS.buyRonka,
    target: MIN_BUY_RON_RONKA,
    unit: "RON",
    // Priced off the same curve as every other spend: fifty RON is worth 450.
    points: 450,
    metric: "ronkaRon",
  },
  {
    id: "vote.found",
    title: "Found a citizen",
    task: "Found a citizen on Ronke Vote",
    game: "vote",
    tier: "bonus",
    group: "citizen",
    cost: "ron",
    target: 1,
    points: 225,
    metric: "citizens",
  },

  // ---- big ticket: the ones that move real money ----
  {
    id: "trophy.claim",
    title: "Claim a trophy",
    task: "Win a PewPew trophy",
    game: "age-of-ronke",
    tier: "bonus",
    group: "trophy",
    cost: "ron",
    art: "/quests/pewpew-trophy.webp",
    target: 1,
    points: 550,
    metric: "trophies",
  },
  /**
   * Horske Races.
   *
   * Priced against the casino quests that ask the same shape of thing rather
   * than invented fresh: one race is one coinflip, three races are three
   * flips, winning is winning, and two markets are two Mines tables. A race
   * costs what the market's offer asks, which is tokens, so the tier matches.
   *
   * Going into the drawn pool is a deliberate call made with the numbers in
   * hand: at the time of writing races see single-digit distinct players a
   * day, so most wallets drawing one of these will be racing for the first
   * time. That is the point of putting it on the board - but it does mean a
   * drawn race quest can cost somebody a clean sweep, which a pinned one
   * could not.
   *
   * All four share one group, which is why they do not read as four separate
   * ones. Four quests in a pool of twenty-five put a race on half of all
   * boards however they are grouped - that much is the draw's arithmetic and
   * cannot be tuned away without dropping quests. What the shared group does
   * fix is concentration: ungrouped, one board in twenty got two race cards
   * at once, which to anybody who does not race is two dead cards instead of
   * one. Grouped, it is never more than one.
   */
  {
    id: "race.one",
    title: "Out of the gate",
    task: "Run a race at Horske",
    game: "horske",
    tier: "core",
    group: "races",
    cost: "tokens",
    target: 1,
    unit: "races",
    points: 100,
    metric: "races",
  },
  {
    id: "race.three",
    title: "Three at the gate",
    task: "Run three races at Horske",
    game: "horske",
    tier: "core",
    group: "races",
    cost: "tokens",
    target: 3,
    unit: "races",
    points: 175,
    metric: "races",
  },
  {
    id: "race.win",
    title: "First past the post",
    task: "Finish first in a race at Horske",
    game: "horske",
    tier: "core",
    group: "races",
    cost: "tokens",
    target: 1,
    unit: "wins",
    // Horske pays places one to three, so "win" on its own reads as "get paid"
    // to anyone who has raced. This card is narrower than the payout, and
    // says so rather than leaving players to find out from a card that never
    // ticks.
    note: "First place only — the podium pays, but this card does not",
    points: 150,
    metric: "raceWins",
  },
  {
    id: "race.stables",
    title: "Two stables",
    task: "Race with two different tokens",
    game: "horske",
    tier: "core",
    group: "races",
    cost: "tokens",
    target: 2,
    unit: "markets",
    note: "Any two of the eight race markets count",
    points: 175,
    metric: "raceMarkets",
  },
  {
    id: "monke.adopt",
    title: "Adopt a monke",
    // Deliberately silent about where the number comes from. The threshold
    // tracks the floor, but the player is asked for a purchase, not given a
    // reading of the market.
    task: "Buy a Ronkeverse monke",
    game: "ronkeverse",
    tier: "bonus",
    group: "monke",
    cost: "big",
    target: 320,
    floorLinked: true,
    scaled: true,
    note: "Pays more the more you spend on it",
    points: 1050,
    metric: "monkeRon",
  },
];

/* ------------------------------------------------------------ the daily draw */

/**
 * Every wallet gets its own five, but every wallet's five are worth the same.
 *
 * Randomness on its own would wreck the leaderboard: one player draws a
 * thousand points of cheap quests while another draws two thousand of
 * expensive ones, and their totals stop being comparable. So the draw is
 * rejection-sampled against a fixed budget — of the 3,402 legal boards, only
 * those landing within TOLERANCE of TARGET are accepted, which is a few
 * hundred to choose from and a day worth the same to everyone.
 *
 * Points per quest stay fixed. A quest is worth what it costs to do, whoever
 * draws it, which is what keeps the numbers on the cards meaningful.
 */
const TARGET_DAY = 1300;
const TOLERANCE = 150;
const DRAW_ATTEMPTS = 200;
/** Boards weighed on each draw before the best is taken, once levelling is on. */
const CANDIDATES = 48;

/**
 * The day the budget started correcting itself.
 *
 * A day's board lands within TOLERANCE of TARGET_DAY, which reads as fair and
 * is not: each day was sampled on its own, so the misses accumulated as a
 * random walk instead of cancelling out. Season one ended with 2,475 points
 * between the best-served and worst-served of the nineteen players who
 * completed every quest they were given — and since all nineteen completed
 * everything, that gap WAS the leaderboard. The player who came eleventh had
 * done nothing differently from the one who won.
 *
 * The target now repays what earlier days overshot, so a season converges
 * instead of wandering. The draw stays a pure function of the day, the wallet
 * and the pool, because the days it reads back over are drawn by this same
 * function.
 */
const CARRY_FROM_DAY = 20741;

/**
 * The day two boards were handed out.
 *
 * A deploy carrying the old gate switched the draw on for a day already in
 * progress, and a second deploy switched it back, so some wallets completed
 * quests on a board that is no longer theirs.
 *
 * Handing everybody both boards was the obvious repair and the wrong one: it
 * gave a nine-card board to people who were never affected, and five of nine
 * is a far easier sweep than five of five — which quietly inflates the one
 * day across the whole table. So the board stays five, and only what somebody
 * actually finished is added back, to the wallets that finished it.
 */
const SPLIT_DAY = 20740;

/**
 * The knobs that changed between the two deploys, so one day can be drawn
 * exactly as the deploy that served it drew it.
 *
 * Reproducing the mid-day board is not a matter of putting the gate back: the
 * commit that served it also handed out four big quests instead of six, drew
 * the rota across the whole season rather than the days the rota was live,
 * and did not discount what a wallet had already drawn before the gate. All
 * four have to move together or the board is a different board.
 */
/** A quota, and the first day it applies to. */
export interface QuotaStep {
  from: number;
  quota: number;
}

interface Rules {
  /**
   * How many big-ticket days this wallet has actually been handed this season
   * before the first change takes effect — counted from the boards it was
   * really served, pool by pool, rather than replayed under today's pool.
   *
   * Without it a change can only aim at a replay, and a replay moves whenever
   * the pool is edited: retiring Mines mid-season shifted it for a seventh of
   * wallets, which is why season two was ending anywhere between five and
   * eight. With it, a change lands everyone on the number.
   */
  given?: number;
  gate: number;
  quota: number;
  /** Changes made to the quota mid-season, oldest first. */
  schedule?: QuotaStep[];
  /** Draw rota days only from days the rota was live. */
  clampRota: boolean;
  /** Take off what the wallet already drew before the gate. */
  discount: boolean;
  /** Book a pre-gate big day against the rota budget rather than the flat one. */
  rotaPreGate: boolean;
  id: string;
}

const NOW: Rules = {
  gate: CARRY_FROM_DAY,
  // Filled below, once the quota it mirrors has been declared.
  quota: 0,
  clampRota: true,
  discount: true,
  rotaPreGate: true,
  id: "now",
};

/** The deploy that was live for most of day 20740, kept so it can be redrawn. */
const MIDDAY: Rules = {
  gate: 20739,
  quota: 4,
  clampRota: false,
  discount: false,
  rotaPreGate: false,
  id: "midday",
};

/**
 * The rules a day is drawn under.
 *
 * A quota set by an admin applies to whole seasons only. It cannot apply from
 * part way through one: raising it adds rota days drawn from anywhere in the
 * season, so a change made on day nine can land on day three — a board
 * somebody already played. Seasons are the smallest unit that cannot be
 * redrawn underneath anybody.
 */
const rulesFor = (day: number, schedule?: QuotaStep[], given?: number): Rules => {
  if (day === SPLIT_DAY) return MIDDAY;
  if (!schedule?.length) return NOW;
  const sorted = [...schedule].sort((a, b) => a.from - b.from);
  return {
    ...NOW,
    schedule: sorted,
    given,
    id:
      `now:${sorted.map((s) => `${s.from}=${s.quota}`).join(",")}` +
      (given === undefined ? "" : `:had${given}`),
  };
};
/** The most one day's target may bend to repay drift. */
const CARRY_STEP = 150;
/** A season's worth of days to read back over, as a safety stop. */
const CARRY_LOOKBACK = 40;

/**
 * Quests too expensive to fit a levelled budget, handed out on a rota instead.
 *
 * Adopting a monke is worth 1,050 against a target of 1,300, so it only fits
 * beside the four cheapest quests on the board — a combination the draw almost
 * never produces. Under the loose band that did not matter; a board 150 over
 * was accepted and the quest appeared about five times a season. Under a
 * levelled budget it never wins against a board that hits the target exactly,
 * and simulation showed it disappearing altogether.
 *
 * It was also the whole of the second unfairness: the only quest whose payout
 * moves with what you spend, drawn between two and nine times a season, which
 * predicted a player's uplift at 0.907. So it is no longer drawn at all. Every
 * wallet is given it on exactly BIG_QUOTA days of the season, picked from the
 * wallet and the season alone, and the target is raised on those days to make
 * room. Same quest, same number of times, different days — which is what
 * players were told the rotation already did.
 *
 * Six, not the four the arithmetic alone would pick: adopting a monke is the
 * one quest that moves the collection, and proof-of-drop wants that volume
 * more than it wants the smallest possible dent in the daily budget. The
 * levelling absorbs it either way, since every wallet is given the same
 * number.
 */
export const BIG_QUOTA = 6;
NOW.quota = BIG_QUOTA;

/**
 * How the five are made up. Two paid quests is the usual board, but a single
 * expensive one has to be allowed to stand in for both — without this, a quest
 * worth most of a day's budget can never be drawn at all, however many
 * attempts the sampler makes. Adopting a monke costs about a floor, and the
 * four cheapest other quests only add up to 325, so every board containing it
 * starts at 1,375: over the old band, every time, forever.
 */
const SHAPES: { cheap: number; paid: number }[] = [
  { cheap: 2, paid: 2 },
  { cheap: 3, paid: 1 },
];

/**
 * The day the shapes came in. Redrawing a board people are halfway through
 * would take quests off them that they have already been scored for, so the
 * change waits for a reset rather than landing mid-day.
 */
const SHAPES_FROM_DAY = 20_698; // 2026-09-02

/**
 * The day the sampler stopped proposing boards that cannot be accepted.
 * Same reason as the shapes: a redraw mid-day takes quests off people who
 * have already been scored for them.
 */
const FEASIBLE_FROM_DAY = 20_705; // 2026-09-09

/**
 * The paid quests that could still land a board in budget, given how much the
 * free and cheap slots can contribute.
 *
 * Without this the draw spends half its attempts proposing boards that are
 * arithmetically impossible — a 225-point quest as the only paid one on a
 * board that has to reach 1,150 — and the quests that *can* fill that slot
 * are crowded out by the retries. Adopting a monke is the clearest victim:
 * it is the best fit for a single-paid board of anything in the pool, and it
 * was appearing least often of all.
 *
 * The bounds ignore group clashes, so the range is if anything wider than
 * what is really reachable. That errs toward keeping a quest in, which is the
 * safe direction — the budget check still has the final say.
 */
function feasiblePaid(
  paid: QuestDef[],
  free: QuestDef[],
  cheap: QuestDef[],
  shape: { cheap: number; paid: number },
  tolerance: number,
  target: number = TARGET_DAY
): QuestDef[] {
  if (!free.length || cheap.length < shape.cheap) return paid;

  const points = (list: QuestDef[]) => list.map((quest) => quest.points).sort((a, b) => a - b);
  const sum = (list: number[]) => list.reduce((total, value) => total + value, 0);

  const freePoints = points(free);
  const cheapPoints = points(cheap);
  const lowFill = freePoints[0] + sum(cheapPoints.slice(0, shape.cheap));
  const highFill = freePoints[freePoints.length - 1] + sum(cheapPoints.slice(-shape.cheap));

  const others = shape.paid - 1;
  const keep = paid.filter((quest) => {
    const rest = points(paid.filter((other) => other.id !== quest.id));
    if (rest.length < others) return true;
    const low = lowFill + quest.points + sum(rest.slice(0, others));
    const high = highFill + quest.points + sum(rest.slice(-others || rest.length).slice(0, others));
    return low <= target + tolerance && high >= target - tolerance;
  });

  // A pool that filters to nothing is a pool with a bigger problem than this.
  return keep.length ? keep : paid;
}

/** FNV-1a, so a wallet seeds its own board without pulling in a hash library. */
function hashAddress(address: string): number {
  let h = 0x811c9dc5;
  const lower = address.toLowerCase();
  for (let i = 0; i < lower.length; i++) {
    h ^= lower.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** mulberry32 — small, fast, and identical everywhere it runs. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  // Neighbouring seeds share a low-entropy first output; burn a few so
  // consecutive days draw genuinely different boards.
  for (let i = 0; i < 12; i++) next();
  return next;
}

export const MIN_WEIGHT = 0.1;
export const MAX_WEIGHT = 5;

export const weightOf = (quest: QuestDef): number =>
  Math.min(MAX_WEIGHT, Math.max(MIN_WEIGHT, Number(quest.weight ?? 1) || 1));

/**
 * Draws from a slot, favouring whatever has been weighted up.
 *
 * Walking a weighted total costs exactly one random number, the same as
 * choosing an index did — and with every weight at 1 it lands on the same
 * index that Math.floor(next() * length) would. So boards drawn from a pool
 * nobody has weighted are identical to the ones drawn before this existed.
 */
function pick(
  items: QuestDef[],
  count: number,
  next: () => number,
  taken: Set<string>
): QuestDef[] {
  const pool = items.filter((q) => !taken.has(q.group));
  const out: QuestDef[] = [];
  while (out.length < count && pool.length > 0) {
    const weights = pool.map(weightOf);
    let target = next() * weights.reduce((sum, w) => sum + w, 0);
    let index = pool.length - 1;
    for (let i = 0; i < pool.length; i++) {
      target -= weights[i];
      if (target < 0) {
        index = i;
        break;
      }
    }
    const [chosen] = pool.splice(index, 1);
    taken.add(chosen.group);
    out.push(chosen);
    // Drop anything measuring the same thing.
    for (let i = pool.length - 1; i >= 0; i--) {
      if (taken.has(pool[i].group)) pool.splice(i, 1);
    }
  }
  return out;
}

export function dayIndex(unix: number = Math.floor(Date.now() / 1000)): number {
  return Math.floor(unix / DAY_SECONDS);
}

export function dayStart(unix: number = Math.floor(Date.now() / 1000)): number {
  return dayIndex(unix) * DAY_SECONDS;
}

export function secondsUntilReset(unix: number = Math.floor(Date.now() / 1000)): number {
  return dayStart(unix) + DAY_SECONDS - unix;
}

/**
 * The five quests for a given day. Same five for everyone, everywhere.
 *
 * The shape is fixed even though the picks are not: one free quest, two that
 * cost a few tokens, two that cost real money. The free slot is the important
 * one — without it a run of expensive draws would lock an empty wallet out of
 * the board entirely.
 */
/**
 * Whether a quest is in play on a given day at all. Retired quests are kept so
 * past days still score but are never drawn again; vote quests only exist on
 * days a voting season covers. One function, so the draw and the fairness
 * report can never disagree about what is eligible — a quest that is merely
 * out of season is not a quest that is priced out of reach.
 */
export type Slot = "free" | "cheap" | "paid";

/**
 * Which of the five slots a quest competes for.
 *
 * It falls out of two fields, which is why it needs saying out loud: the paid
 * slot is the bonus tier, and the other two split on whether the quest costs
 * anything. Deriving it in one total function rather than three filters means
 * a quest is always in exactly one slot — set free and bonus together and the
 * old filters put it in two at once, which is a board that can draw the same
 * quest twice.
 */
export function slotOf(quest: QuestDef): Slot {
  if (quest.tier === "bonus") return "paid";
  return quest.cost === "free" ? "free" : "cheap";
}

export function drawableOn(quest: QuestDef, day: number): boolean {
  if (quest.retired) return false;
  if (quest.game === "vote" && !voteOpenOn(day)) return false;
  return true;
}

/** What a board is worth against the budget: the fixed numbers, never the market. */
const worthOf = (set: QuestDef[]) => set.reduce((sum, q) => sum + q.points, 0);

/** Seasons turn over at 07:00 UTC, so a day is asked about at its last second. */
const seasonFloorDay = (day: number) =>
  seasonDays(seasonAt(day * 86_400 + 86_399)).fromDay;

const seasonSpan = (day: number) => {
  const season = seasonAt(day * 86_400 + 86_399);
  const { fromDay, toDay } = seasonDays(season);
  return { fromDay, length: toDay - fromDay + 1 };
};

const clampCarry = (n: number) => Math.max(-CARRY_STEP, Math.min(CARRY_STEP, n));

/** A quest the levelled budget cannot absorb, so it goes on the rota instead. */
const isBig = (quest: QuestDef) => quest.cost === "big";

/**
 * The days this wallet is given the big quest, this season.
 *
 * A partial shuffle of the season's days seeded on the wallet and the season
 * start, so every wallet gets exactly the same number of them and no two
 * wallets get the same days. Nothing is stored: the same wallet and season
 * always produce the same rota.
 */
function pickDays(days: number[], take: number, seed: number): number[] {
  const next = rng(seed);
  const bag = [...days];
  const n = Math.min(take, bag.length);
  for (let i = 0; i < n; i++) {
    const j = i + Math.floor(next() * (bag.length - i));
    [bag[i], bag[j]] = [bag[j], bag[i]];
  }
  return bag.slice(0, n);
}

/**
 * The days this wallet is given the big quest, this season.
 *
 * Without a mid-season change this is one partial shuffle of the season's
 * days, seeded on the wallet and the season start, so every wallet gets the
 * same number of them and no two wallets get the same days.
 *
 * A change is where the care goes. Re-picking the whole season would move
 * days that have already been played — raising the number only ever adds
 * days, but an added day is drawn from anywhere in the season and can land
 * behind today, redrawing a board somebody already finished. So a change
 * keeps every day handed out before it and re-picks only from the day it
 * starts. Nothing behind that day can move, whichever way the number went.
 *
 * Lowering below what has already gone out takes nothing back: those days
 * were played. The season simply ends on the higher number.
 */
function bigDaysFor(address: string, day: number, quota: number, rules: Rules): Set<number> {
  const { fromDay, length } = seasonSpan(day);
  const end = fromDay + length - 1;
  const seed = ((fromDay * 2654435761) ^ hashAddress(address) ^ 0x9e3779b9) >>> 0;
  // Only days the rota is actually live can hold one. Season two started
  // before the rule did, and a day drawn from before the gate would simply be
  // dropped — one wallet getting five while its neighbour got six, which is
  // the exact unfairness this replaced. Later seasons start after the gate, so
  // the clamp does nothing to them.
  const first = rules.clampRota ? Math.max(fromDay, rules.gate) : fromDay;

  // The season always opens on a number. A change is laid over that, never
  // used in place of it — without the opening step a schedule would discard
  // every rota day before the change, which is the precise thing it exists to
  // protect.
  const steps = [{ from: first, quota }, ...(rules.schedule ?? [])];

  let chosen: number[] = [];
  // What the wallet has really been handed before the change being worked on.
  // The count the caller supplies runs up to the first change; after that this
  // has to keep its own books, because the days between one change and the
  // next are ones this very function just handed out.
  let had = rules.given;
  let previous: number | null = null;
  steps.forEach((step, index) => {
    const edge = Math.max(first, step.from);
    if (index > 0 && had !== undefined && previous !== null) {
      had += chosen.filter((d) => d >= previous! && d < edge).length;
    }
    // Days already handed out before this change stand.
    chosen = chosen.filter((d) => d < edge);
    const open: number[] = [];
    for (let d = edge; d <= end; d++) if (!chosen.includes(d)) open.push(d);
    // Against what it has had: the true count where the caller knows it, and
    // the replayed rota days otherwise — in which case the caller has already
    // taken off anything drawn before the gate.
    //
    // The season's own step is never measured this way. It is what defines
    // the number, and it has to hand out the same days it always has.
    const already = index === 0 || had === undefined ? chosen.length : had;
    chosen = [...chosen, ...pickDays(open, Math.max(0, step.quota - already), seed)];
    if (index > 0) previous = edge;
  });
  return new Set(chosen);
}

/**
 * Big quests this wallet already drew this season, before the rota existed.
 *
 * Season two opened four days before the gate, and on those days the quest was
 * still drawn by luck — a third of wallets got one, some got two. Those days
 * cannot be redrawn; players have already played them. So the rota hands out
 * what is left instead, and a wallet that got lucky early simply gets fewer
 * later. Every wallet still ends the season on the same number.
 *
 * Counted across the whole pre-gate stretch rather than up to today, so the
 * quota is the same number on every day of the season. Seasons that start
 * after the gate have no such days and skip the loop entirely.
 */
function preGateBigs(address: string, day: number, pool: QuestDef[], rules: Rules): number {
  const { fromDay } = seasonSpan(day);
  let seen = 0;
  // boardFor does not consult the rota before the gate, so this cannot recurse.
  for (let d = fromDay; d < rules.gate; d++) {
    seen += boardFor(d, address, pool, TARGET_DAY, rules).filter(isBig).length;
  }
  return seen;
}

/**
 * What this wallet was actually handed before the gate, the split day included.
 *
 * `preGateBigs` replays those days under today's rulebook, which is right for
 * the discount it feeds — that discount has been in force since the gate and
 * changing it now would move days already played. But it is wrong as an answer
 * to "how many has this wallet had", because day 20740 was served under the
 * old rulebook, and for about a fifth of wallets the two disagree by one.
 *
 * That one day is the entire reason season two does not end level: wallets
 * with the same discount finish anywhere between five and eight. A mid-season
 * change is the one safe moment to put it right, since it only ever re-picks
 * days nobody has played yet.
 */
function preGateServed(address: string, day: number, pool: QuestDef[]): number {
  const { fromDay } = seasonSpan(day);
  let seen = 0;
  // Drawn as the day itself was drawn: rulesFor picks the rulebook, so the
  // split day answers for itself. Nothing here carries a schedule, so this
  // cannot come back round.
  for (let d = fromDay; d < NOW.gate; d++) {
    seen += drawOne(d, address, pool).filter(isBig).length;
  }
  return seen;
}

let rotaCache = new Map<string, Set<number>>();
let rotaCachePool: QuestDef[] | null = null;

function bigDaysCached(address: string, day: number, pool: QuestDef[], rules: Rules): Set<number> {
  const { fromDay } = seasonSpan(day);
  if (rotaCachePool !== pool) {
    rotaCache = new Map();
    rotaCachePool = pool;
  }
  const key = `${rules.id}:${fromDay}:${address.toLowerCase()}`;
  let hit = rotaCache.get(key);
  if (!hit) {
    if (rotaCache.size > 4000) rotaCache = new Map();
    const off = rules.discount ? preGateBigs(address, day, pool, rules) : 0;
    const quota = Math.max(0, rules.quota - off);
    // The season's own number keeps the discount it has always had, because
    // changing it would redraw days already played. A change levels the
    // season instead: it aims at what the wallet was actually given, so
    // everybody finishes on the same number whatever the gate left behind.
    const served =
      rules.given !== undefined
        ? 0
        : rules.discount && rules.schedule?.length
          ? preGateServed(address, day, pool)
          : off;
    const scheduled = rules.schedule?.map((s) => ({
      ...s,
      quota: Math.max(0, s.quota - served),
    }));
    hit = bigDaysFor(address, day, quota, { ...rules, schedule: scheduled });
    rotaCache.set(key, hit);
  }
  return hit;
}

/**
 * How far ahead of the budget this wallet is, this season.
 *
 * Replays its own earlier boards — the draw is pure, so they can be recomputed
 * rather than stored — and sums what each was worth against that day's target.
 * Days before the rule existed are replayed exactly as they were handed out,
 * but their drift still counts: the point is to level the season.
 */
/**
 * Two running balances, because there are two kinds of day.
 *
 * A single balance could not level both. An ordinary day is budgeted at 1,300
 * and a rota day at roughly 1,850, so folding them together meant the carry
 * spent the season chasing the rota premium — and how much of it got repaid
 * depended on whether a wallet's rota days fell early or late. Wallets drifted
 * 170 points a day apart on that alone, which was worse than no levelling.
 *
 * Each series now repays only itself: ordinary days converge on the flat
 * target, rota days converge on the rota target, and every wallet gets the
 * same number of each.
 */
interface Carry {
  ordinary: number;
  rota: number;
}

const NO_CARRY: Carry = { ordinary: 0, rota: 0 };

function stepCarry(
  before: Carry,
  d: number,
  address: string,
  pool: QuestDef[],
  rules: Rules
): Carry {
  if (d < rules.gate) {
    const board = boardFor(d, address, pool, TARGET_DAY, rules);
    // A pre-gate day that drew the big quest spends one of this season's
    // six, but it was budgeted as an ordinary day — around 1,300 where a
    // rota day gets 1,850. Left alone, the wallet is simply short the
    // difference for the rest of the season. Booking it against the rota
    // budget puts that shortfall on the ordinary carry, which has the whole
    // season to pay it back.
    const against =
      rules.rotaPreGate && board.some(isBig)
        ? rotaTarget(d, address, pool, true)
        : TARGET_DAY;
    return { ...before, ordinary: before.ordinary + worthOf(board) - against };
  }
  const rota = bigDaysCached(address, d, pool, rules).has(d);
  const flat = rotaTarget(d, address, pool, rota);
  const target = flat - clampCarry(rota ? before.rota : before.ordinary);
  const drift = worthOf(boardFor(d, address, pool, target, rules)) - flat;
  return rota
    ? { ...before, rota: before.rota + drift }
    : { ...before, ordinary: before.ordinary + drift };
}

function carryFor(
  day: number,
  address: string | undefined,
  pool: QuestDef[],
  rules: Rules
): Carry {
  if (!address || day < rules.gate) return NO_CARRY;

  const floor = seasonFloorDay(day);
  const from = Math.max(floor, day - CARRY_LOOKBACK);

  // The fold is a prefix: a day's drift depends only on the days before it, so
  // yesterday's answer is today's, one step short. Worth the care — replaying
  // the whole season for every board made simulating a pool take eleven
  // seconds instead of seventy milliseconds, which is an admin panel that
  // never finishes loading. Only when the window is the season so far can
  // yesterday be built on; a sliding window or the day before the season
  // started replays instead.
  if (from === floor && day - 1 >= rules.gate && seasonFloorDay(day - 1) === floor) {
    return stepCarry(cachedCarry(day - 1, address, pool, rules), day - 1, address, pool, rules);
  }

  let carry: Carry = { ordinary: 0, rota: 0 };
  for (let d = from; d < day; d++) carry = stepCarry(carry, d, address, pool, rules);
  return carry;
}

/** The flat budget for a day of its kind, before any repayment. */
function rotaTarget(
  day: number,
  address: string | undefined,
  pool: QuestDef[],
  rota: boolean
): number {
  if (!rota || !address) return TARGET_DAY;
  const live = pool.filter((quest) => drawableOn(quest, day));
  const big = live.filter(isBig);
  const paid = live.filter((q) => slotOf(q) === "paid" && !isBig(q));
  if (!big.length || !paid.length) return TARGET_DAY;
  const meanPaid = paid.reduce((sum, q) => sum + q.points, 0) / paid.length;
  const meanBig = big.reduce((sum, q) => sum + q.points, 0) / big.length;
  // The big quest stands in for an ordinary paid pick, so only the difference
  // is added to the day's budget.
  return TARGET_DAY + meanBig - meanPaid;
}

/**
 * Today's budget: the flat target, less what earlier days overspent, plus room
 * for the big quest when the rota says today is its day.
 */
function budgetFor(
  day: number,
  address: string | undefined,
  pool: QuestDef[],
  carry: Carry,
  rules: Rules
): number {
  const rota =
    !!address && day >= rules.gate && bigDaysCached(address, day, pool, rules).has(day);
  const flat = rotaTarget(day, address, pool, rota);
  return flat - clampCarry(rota ? carry.rota : carry.ordinary);
}

/**
 * Replaying a season costs a few hundred draws, and the scoring pass and the
 * page ask for the same wallet repeatedly. Keyed by the pool it was computed
 * against, so an edited pool is never answered from the old one.
 */
let carryCache = new Map<string, Carry>();
let carryCachePool: QuestDef[] | null = null;

function cachedCarry(
  day: number,
  address: string | undefined,
  pool: QuestDef[],
  rules: Rules
): Carry {
  if (!address || day < rules.gate) return NO_CARRY;
  if (carryCachePool !== pool) {
    carryCache = new Map();
    carryCachePool = pool;
  }
  const key = `${rules.id}:${day}:${address.toLowerCase()}`;
  const hit = carryCache.get(key);
  if (hit !== undefined) return hit;
  const value = carryFor(day, address, pool, rules);
  carryCache.set(key, value);
  return value;
}

export function questsForDay(
  day: number = dayIndex(),
  address?: string,
  pool: QuestDef[] = BASE_POOL,
  schedule?: QuotaStep[],
  given?: number
): QuestDef[] {
  return drawOne(day, address, pool, schedule, given);
}

function drawOne(
  day: number,
  address: string | undefined,
  pool: QuestDef[],
  schedule?: QuotaStep[],
  given?: number
): QuestDef[] {
  const rules = rulesFor(day, schedule, given);
  const carry = cachedCarry(day, address, pool, rules);
  return boardFor(day, address, pool, budgetFor(day, address, pool, carry, rules), rules);
}

/**
 * Boards already drawn, keyed by everything the draw depends on.
 *
 * The levelling asks for the same board twice — once as history, replayed to
 * work out what today's budget should be, and once as today — and the draw
 * weighs a batch of candidates each time. Keeping the answer is the
 * difference between a panel that simulates a pool in a moment and one that
 * takes seconds over it.
 */
let boardCache = new Map<string, QuestDef[]>();
let boardCachePool: QuestDef[] | null = null;

function boardFor(
  day: number,
  address: string | undefined,
  pool: QuestDef[],
  target: number,
  rules: Rules = NOW
): QuestDef[] {
  if (boardCachePool !== pool) {
    boardCache = new Map();
    boardCachePool = pool;
  }
  const key = `${rules.id}:${day}:${address?.toLowerCase() ?? ""}:${target}`;
  const hit = boardCache.get(key);
  if (hit) return [...hit];
  const drawn = drawBoard(day, address, pool, target, rules);
  if (boardCache.size > 20_000) boardCache = new Map();
  boardCache.set(key, drawn);
  return [...drawn];
}

function drawBoard(
  day: number,
  address: string | undefined,
  pool: QuestDef[],
  target: number,
  rules: Rules = NOW
): QuestDef[] {
  const all = pool.filter((quest) => drawableOn(quest, day));
  // Once the rota is running, the big quest appears only on its own days, and
  // on those days it is the paid pick rather than a lucky one.
  const levelling = day >= rules.gate;
  const onRota = levelling && !!address && bigDaysCached(address, day, pool, rules).has(day);
  const live = levelling ? all.filter((q) => (isBig(q) ? onRota : true)) : all;

  const free = live.filter((q) => slotOf(q) === "free");
  const cheap = live.filter((q) => slotOf(q) === "cheap");
  const paid = live.filter((q) => slotOf(q) === "paid");

  const seed = (day * 2654435761) ^ (address ? hashAddress(address) : 0);
  const next = rng(seed >>> 0);

  // Boards before the change are drawn exactly as they were, down to the
  // random stream: picking a shape consumes a number, so a day that has only
  // one shape must not ask for one.
  const shaped = day >= SHAPES_FROM_DAY;
  const shapes = shaped ? SHAPES : SHAPES.slice(0, 1);
  const tolerance = shaped ? TOLERANCE : 75;

  // Filtering the paid pool consumes no randomness, so days before the change
  // draw exactly as they did.
  const feasible = day >= FEASIBLE_FROM_DAY;

  const bigOnes = live.filter(isBig);
  const draw = () => {
    // A rota day always takes the two-paid shape. Left free to vary, the big
    // quest landed beside either one paid slot or two, and the four-hundred
    // point difference between those boards reopened the very gap the rota
    // closes — the first run of this came out wider than no levelling at all.
    const shape =
      onRota && bigOnes.length
        ? SHAPES[0]
        : shapes.length > 1
          ? shapes[Math.floor(next() * shapes.length)]
          : shapes[0];
    const offer = feasible ? feasiblePaid(paid, free, cheap, shape, tolerance, target) : paid;
    const taken = new Set<string>();
    // On its rota day the big quest is not drawn against the others, it is
    // simply there; the shape's remaining paid slot is filled as usual.
    const forced = onRota && bigOnes.length ? [bigOnes[0]] : [];
    for (const quest of forced) taken.add(quest.id);
    return [
      ...pick(free, 1, next, taken),
      ...pick(cheap, shape.cheap, next, taken),
      ...forced,
      ...pick(offer, Math.max(0, shape.paid - forced.length), next, taken),
    ];
  };

  const worth = worthOf;

  let chosen = draw();
  let best = Math.abs(worth(chosen) - target);

  /**
   * Weigh a batch of boards rather than taking the first that fits.
   *
   * Stopping at the first board inside the band threw away the only freedom
   * the draw has: hundreds of boards land on budget on a given day, and which
   * one was handed over came down to whichever the generator produced first.
   * Judging a batch costs a fraction of a millisecond and is what lets the
   * levelled target actually bite.
   */
  for (let i = 0; i < DRAW_ATTEMPTS; i++) {
    const enough = levelling ? i >= CANDIDATES : true;
    if (enough && best <= tolerance) break;
    const candidate = draw();
    if (candidate.length < QUESTS_PER_DAY) continue;
    const gap = Math.abs(worth(candidate) - target);
    if (gap < best) {
      best = gap;
      chosen = candidate;
    }
  }

  // Cheapest first, so the board reads as a ramp rather than a wall.
  const order: CostTier[] = ["free", "tokens", "ron", "big"];
  return chosen.sort(
    (a, b) => order.indexOf(a.cost) - order.indexOf(b.cost) || a.points - b.points
  );
}

/**
 * What a quest is worth today. The fixed number, unless a moving price says
 * otherwise — and then only within sight of it, because the draw budgets
 * against the fixed number and cannot see the market.
 */
export function pointsFor(quest: QuestDef, context: QuestContext = {}): number {
  if (!quest.floorLinked || !context.floorRon) return quest.points;
  const moved = pointsForRon(context.floorRon * TYPICAL_BUY_SHARE);
  const band = quest.points * DYNAMIC_POINTS_BAND;
  return Math.min(
    Math.round(quest.points + band),
    Math.max(Math.round(quest.points - band), moved)
  );
}

/**
 * How far above the day's own price a single purchase is still paid for.
 *
 * There has to be a ceiling: the ladder is a square root of RON, so ten
 * thousand of them pays 5,550 — three days of quests for one click, and a
 * leaderboard that measures nothing but who has the most money. But the
 * ceiling has to sit well above what the quest asks for, or it stops being a
 * ladder at all.
 */
export const SPEND_CEILING = 2;

/**
 * What a scaled quest paid, from what was actually spent.
 *
 * Measured against the day's price rather than the quest's fixed number,
 * because the fixed number does not move and the floor does. Pinned to the
 * fixed number, the ceiling landed at 659 RON against a floor of 654 — so a
 * monke at the floor and a monke at fourteen times the floor paid the same
 * 1,470, and the card's promise that it "pays more the more you spend" was
 * true only of purchases nobody could make. Tied to the price instead, the
 * ladder runs to about three times the floor and moves with it.
 */
export function earnedPoints(
  quest: QuestDef,
  spent: number,
  context: QuestContext = {}
): number {
  // A ceiling and no floor. Holding the bottom up would pay a small purchase
  // as though it were a large one, which is the opposite of scaling — the
  // ladder is allowed to run all the way down.
  return Math.min(
    Math.round(pointsFor(quest, context) * SPEND_CEILING),
    pointsForRon(spent)
  );
}

/** What the day's scoring needs from outside the wallet itself. */
export interface QuestContext {
  floorRon?: number;
  /** Consecutive clean sweeps ending yesterday. Today's sweep extends it. */
  priorStreak?: number;
}

export interface ScoredQuest extends QuestDef {
  value: number;
  done: boolean;
  href: string;
  art: string;
  gameLabel: string;
  /** Resolved from the metric, so a card never has to work it out. */
  needsLogs: boolean;
}

export interface DailyScore {
  day: number;
  quests: ScoredQuest[];
  /**
   * Quests pinned onto the day for everyone, on top of the five. They pay
   * like any other quest but are not part of the clean sweep — a board that
   * grew a sixth quest at lunchtime should not move the finish line for
   * somebody who was one away from it.
   */
  extra: ScoredQuest[];
  done: number;
  /** Points from finished quests, before the clean-sweep bonus. */
  points: number;
  /** Awarded once all five are done, multiplied by the streak. */
  bonus: number;
  /** Consecutive sweeps including today, and what it is worth. */
  streak: number;
  multiplier: number;
  /** points + bonus. */
  total: number;
  maxPoints: number;
}

/**
 * The day's board flattened to one row per quest, for the record.
 *
 * The scorer works all of this out and the day's totals throw it away; this
 * is the same numbers, kept. Pinned quests are marked rather than dropped —
 * they pay like any other quest and a completion rate that silently mixed
 * them with the drawn five would be reading two different things at once.
 */
export function questResults(score: DailyScore) {
  const row = (quest: ScoredQuest, pinned: boolean) => ({
    id: quest.id,
    done: quest.done,
    points: quest.done ? quest.points : 0,
    progress: quest.value,
    target: quest.target,
    pinned,
  });
  return [
    ...score.quests.map((quest) => row(quest, false)),
    ...score.extra.map((quest) => row(quest, true)),
  ];
}

/**
 * Mines went down with the infrastructure, and a quest nobody can finish is
 * not a quest — it is a lost day and, worse, a lost streak, for everybody who
 * happened to draw one. So on the days it was out, a Mines quest counts as
 * done for whoever drew it.
 *
 * Written as the days themselves rather than a flag, because the board for a
 * past day has to score the same way for ever: a switch turned off next week
 * would quietly take the credit back off the leaderboard. Mines is retired
 * from the pool from the day after, so this window does not grow.
 */
export const MINES_OUT_FROM = 20748;
export const MINES_OUT_TO = 20749;

const isMinesQuest = (quest: QuestDef) =>
  quest.id.startsWith("mines.") || quest.metric.startsWith("mines");

/** Whether this quest, on this day, is credited rather than measured. */
export const creditedOn = (quest: QuestDef, day: number) =>
  day >= MINES_OUT_FROM && day <= MINES_OUT_TO && isMinesQuest(quest);

/** What a credited quest says on the card, so a tick nobody earned is explained. */
export const CREDIT_NOTE = "Mines was down — credited";

export function scoreDay(
  stats: DailyStats,
  day: number = dayIndex(),
  context: QuestContext = {},
  address?: string,
  pool: QuestDef[] = BASE_POOL,
  featured: string[] = [],
  schedule?: QuotaStep[],
  given?: number
): DailyScore {
  const score = (quest: QuestDef): ScoredQuest => {
    const read = measure(quest);
    if (!creditedOn(quest, day)) return read;
    // Credited rather than measured: full marks, the points it was worth, and
    // a line on the card saying why it is ticked.
    return {
      ...read,
      value: read.target,
      done: true,
      points: pointsFor(quest, context),
      note: CREDIT_NOTE,
    };
  };

  const measure = (quest: QuestDef): ScoredQuest => {
    const threshold = targetFor(quest, context);
    const measured = readMetric(quest.metric, stats);
    const finished = measured >= threshold;

    if (quest.scaled) {
      return {
        ...quest,
        // Pass or fail on the card, with nothing to fill: what varies is the
        // payout, not the progress. The threshold stays out of sight.
        target: 1,
        value: finished ? 1 : 0,
        unit: undefined,
        done: finished,
        points: finished ? earnedPoints(quest, measured, context) : pointsFor(quest, context),
        // Somebody who bought something that did not count is owed an answer,
        // and staying silent is how a hidden bar becomes a bug report.
        note:
          !finished && measured > 0
            ? "That one was too cheap to count — buy one properly listed"
            : quest.note,
        needsLogs: needsLogs(quest),
        href: quest.link ?? GAME_LINKS[quest.game],
        art: quest.art ?? GAME_ART[quest.game],
        gameLabel: GAME_LABELS[quest.game],
      };
    }

    const target = threshold;
    const value = Math.min(measured, target);
    return {
      ...quest,
      target,
      value,
      done: value >= target,
      points: pointsFor(quest, context),
      needsLogs: needsLogs(quest),
      href: quest.link ?? GAME_LINKS[quest.game],
      art: quest.art ?? GAME_ART[quest.game],
      gameLabel: GAME_LABELS[quest.game],
    };
  };

  const drawn = questsForDay(day, address, pool, schedule, given);
  const onBoard = new Set(drawn.map((quest) => quest.id));

  const quests = drawn.map(score);
  // A pinned quest somebody already drew is just that quest, not two of it.
  const extra = featured
    .filter((id) => !onBoard.has(id))
    .map((id) => pool.find((quest) => quest.id === id))
    .filter((quest): quest is QuestDef => !!quest && drawableOn(quest, day))
    .map(score);

  const done = quests.filter((q) => q.done).length;
  const points = [...quests, ...extra]
    .filter((q) => q.done)
    .reduce((sum, q) => sum + q.points, 0);

  // The split day can hand somebody more than five, so this is a floor
  // rather than an equality — seven finished is not fewer than five.
  const swept = done >= QUESTS_PER_DAY;
  const streak = swept ? (context.priorStreak ?? 0) + 1 : 0;
  const multiplier = streakMultiplier(streak);
  const bonus = swept ? Math.round(ALL_DONE_BONUS * multiplier) : 0;

  return {
    day,
    quests,
    extra,
    done,
    points,
    bonus,
    streak,
    multiplier,
    total: points + bonus,
    // What today is worth if they finish it, streak included.
    maxPoints:
      [...quests, ...extra].reduce((sum, q) => sum + q.points, 0) +
      Math.round(ALL_DONE_BONUS * streakMultiplier((context.priorStreak ?? 0) + 1)),
  };
}
