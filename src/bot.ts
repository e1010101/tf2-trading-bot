import { setTimeout as sleep } from 'node:timers/promises';
import type { Config } from './config.ts';
import { canAfford, formatPrice, formatRef, holdingsValueScrap } from './currency.ts';
import type { TradeExecutor } from './execution/executor.ts';
import { describeBook, findOpportunities, findOpportunity, hasTradeInfo, keyRateFromBook } from './strategy/arbitrage.ts';
import type { ListingFilter } from './strategy/arbitrage.ts';
import { KEY_SKU } from './types.ts';
import type { Currencies, Holdings, KeyRate, Listing, MarketDataSource, Opportunity } from './types.ts';

export interface TradeRecord {
  time: string;
  sku: string;
  dryRun: boolean;
  ok: boolean;
  reason?: string;
  seller: string;
  sellerItemId?: string;
  buyPrice: Currencies;
  buyer: string;
  sellPrice: Currencies;
  profitScrap: number;
}

export interface BotOptions {
  log?: (msg: string) => void;
  /** Only trade against listings the live executor can act on (item ID and trade URLs known). */
  requireTradeInfo?: boolean;
  /** Called once per attempted trade, successful or not. */
  recordTrade?: (t: TradeRecord) => void;
}

export interface TickReport {
  /** Null when the key book was unusable and the tick was skipped. */
  valueScrap: number | null;
  executed: Opportunity[];
}

/** Identifies a sell listing within one scan: the item for sale, else the seller and their price. */
function sellKey(l: Listing): string {
  return l.itemId ?? `${l.steamId}:${l.price.keys}:${l.price.scrap}`;
}

export class Bot {
  readonly #cfg: Config;
  readonly #market: MarketDataSource;
  readonly #executor: TradeExecutor;
  readonly #log: (msg: string) => void;
  readonly #requireTradeInfo: boolean;
  readonly #recordTrade: (t: TradeRecord) => void;
  /**
   * Seller item IDs we have already traded for. A listing can stay in the snapshot for a while
   * after it fills; without this, paper trading counts the same key every minute and live
   * trading would resend offers for an item that is gone.
   */
  readonly #usedItems = new Set<string>();

  constructor(cfg: Config, market: MarketDataSource, executor: TradeExecutor, opts: BotOptions = {}) {
    this.#cfg = cfg;
    this.#market = market;
    this.#executor = executor;
    this.#log = opts.log ?? console.log;
    this.#requireTradeInfo = opts.requireTradeInfo ?? false;
    this.#recordTrade = opts.recordTrade ?? (() => {});
  }

  #notUsed = (l: Listing): boolean => !(l.intent === 'sell' && l.itemId && this.#usedItems.has(l.itemId));

  #filter(): ListingFilter {
    return {
      now: Math.floor(Date.now() / 1000),
      maxListingAgeS: this.#cfg.maxListingAgeS,
      ownSteamId: this.#cfg.steamId,
    };
  }

  /** One scan of the watchlist: price keys, look for crossed books, execute what passes risk checks. */
  async tick(): Promise<TickReport> {
    const filter = this.#filter();
    const keyBook = await this.#market.getListings(KEY_SKU);
    const rate = keyRateFromBook(keyBook, filter);
    if (!rate) {
      this.#log(`key book has no tradable buy or sell side (${describeBook(keyBook, filter)}); skipping tick`);
      return { valueScrap: null, executed: [] };
    }

    const executed: Opportunity[] = [];
    for (const sku of this.#cfg.watchlist) {
      try {
        const listings = sku === KEY_SKU ? keyBook : await this.#market.getListings(sku);
        await this.#tradeItem(sku, listings, rate, executed);
      } catch (err) {
        this.#log(`${sku}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const holdings = await this.#executor.getHoldings();
    const valueScrap = holdingsValueScrap(holdings, rate);
    this.#log(
      `backpack: ${formatPrice(holdings)} = ${formatRef(valueScrap)} ` +
        `(key ${formatRef(rate.buy)} / ${formatRef(rate.sell)})`,
    );
    return { valueScrap, executed };
  }

  /**
   * Trades one item for as long as a crossed pair passes the risk checks, adding each fill to
   * `executed`. The book is read again after every fill, because a trade takes time and changes
   * what the counterparties still offer. A failed attempt ends the item's turn until the next
   * scan: if a leg failed, repeating it against the same book could strand more items.
   */
  async #tradeItem(sku: string, firstBook: Listing[], rate: KeyRate, executed: Opportunity[]): Promise<void> {
    /** Sell listings attempted this scan. Covers the ones without an item ID, which #usedItems can't. */
    const tried = new Set<string>();
    /** Kinds of skip already logged for this item this scan. */
    const explained = new Set<string>();
    const untried = (l: Listing): boolean => this.#notUsed(l) && !(l.intent === 'sell' && tried.has(sellKey(l)));
    const usable = (l: Listing): boolean => untried(l) && (!this.#requireTradeInfo || hasTradeInfo(l));

    for (let listings = firstBook; ; listings = await this.#market.getListings(sku)) {
      const filter = this.#filter();
      const candidates = findOpportunities(sku, listings, rate, filter, this.#cfg.minProfitScrap, usable);
      if (!candidates.length) {
        if (this.#requireTradeInfo && findOpportunity(sku, listings, rate, filter, this.#cfg.minProfitScrap, untried)) {
          this.#log(`${sku}: book is crossed, but no counterparty pair with known trade URLs yet`);
        }
        return;
      }
      const opp = await this.#firstAllowed(sku, candidates, explained);
      if (!opp) return;

      const res = await this.#executor.execute(opp);
      // Never retry the same item: it filled, or its seller didn't accept our offer.
      if (opp.buyFrom.itemId) this.#usedItems.add(opp.buyFrom.itemId);
      tried.add(sellKey(opp.buyFrom));
      this.#recordTrade({
        time: new Date().toISOString(),
        sku,
        dryRun: this.#cfg.dryRun,
        ok: res.ok,
        reason: res.reason,
        seller: opp.buyFrom.steamId,
        sellerItemId: opp.buyFrom.itemId,
        buyPrice: opp.buyFrom.price,
        buyer: opp.sellTo.steamId,
        sellPrice: opp.sellTo.price,
        profitScrap: opp.profitScrap,
      });
      if (!res.ok) {
        this.#log(`${sku}: execution failed: ${res.reason ?? 'unknown'}`);
        return;
      }
      executed.push(opp);
      this.#log(
        `${sku}: bought for ${formatPrice(opp.buyFrom.price)} from ${opp.buyFrom.steamId}, ` +
          `sold for ${formatPrice(opp.sellTo.price)} to ${opp.sellTo.steamId} ` +
          `(+${formatRef(opp.profitScrap)})`,
      );
    }
  }

  /**
   * The first candidate, best first, that passes every risk check, or null. Logs each kind of
   * skip once per item per scan.
   *
   * A buyer whose best pair is implausibly profitable is dropped altogether rather than paired
   * with a dearer seller: the profit is implausible because the buyer wants a different variant,
   * and a smaller profit on the same buyer is the same mismatch.
   */
  async #firstAllowed(sku: string, candidates: Opportunity[], explained: Set<string>): Promise<Opportunity | null> {
    const skip = (kind: string, why: string): void => {
      if (!explained.has(kind)) this.#log(`${sku}: skip, ${why}`);
      explained.add(kind);
    };
    const implausibleBuyers = new Set<Listing>();
    let holdings: Holdings | undefined;
    for (const opp of candidates) {
      if (implausibleBuyers.has(opp.sellTo)) continue;
      if (opp.profitScrap * 100 > this.#cfg.maxProfitPct * opp.costScrap) {
        implausibleBuyers.add(opp.sellTo);
        skip(
          'profit',
          `+${formatRef(opp.profitScrap)} on ${formatRef(opp.costScrap)} is over ` +
            `${this.#cfg.maxProfitPct}%; probably a buyer wanting a special variant`,
        );
      } else if (opp.costScrap > this.#cfg.maxTradeCostScrap) {
        skip('cost', `cost ${formatRef(opp.costScrap)} over per-trade cap`);
      } else if (!canAfford((holdings ??= await this.#executor.getHoldings()), opp.buyFrom.price)) {
        skip('funds', `cannot pay ${formatPrice(opp.buyFrom.price)}`);
      } else {
        return opp;
      }
    }
    return null;
  }

  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.tick();
      } catch (err) {
        this.#log(`tick failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      // Rejects when aborted, which is how the wait is cut short. Unlike a hand-rolled timer with
      // an abort listener, this removes its listener once the wait is over.
      await sleep(this.#cfg.pollIntervalS * 1000, undefined, { signal }).catch(() => {});
    }
  }
}
