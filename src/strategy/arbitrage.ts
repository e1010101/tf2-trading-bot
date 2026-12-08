import { costInScrap, proceedsInScrap } from '../currency.ts';
import { KEY_SKU } from '../types.ts';
import type { KeyRate, Listing, Opportunity } from '../types.ts';

export interface ListingFilter {
  /** Epoch seconds. */
  now: number;
  maxListingAgeS: number;
  /** Our own SteamID64; our listings are never counterparties. */
  ownSteamId?: string;
}

export type RejectReason = 'notAutomatic' | 'own' | 'stale' | 'keyPricedKey' | 'special';

/** Why a listing can't be traded against right now, or null if it can. */
export function rejectReason(l: Listing, f: ListingFilter): RejectReason | null {
  if (!l.automatic) return 'notAutomatic';
  if (l.steamId === f.ownSteamId) return 'own';
  if (f.now - l.updatedAt > f.maxListingAgeS) return 'stale';
  // Keys are only ever priced in metal; a key listing asking for keys is junk.
  if (l.sku === KEY_SKU && l.price.keys > 0) return 'keyPricedKey';
  if (l.special) return 'special';
  return null;
}

/** Listings we can actually trade against right now. */
export function tradable(listings: Listing[], f: ListingFilter): Listing[] {
  return listings.filter((l) => rejectReason(l, f) === null);
}

/** One-line summary of a book: how many listings per side, and why the rest were dropped. */
export function describeBook(listings: Listing[], f: ListingFilter): string {
  const counts = { buy: 0, sell: 0 };
  const rejected: Partial<Record<RejectReason, number>> = {};
  for (const l of listings) {
    const r = rejectReason(l, f);
    if (r) rejected[r] = (rejected[r] ?? 0) + 1;
    else counts[l.intent]++;
  }
  const drops = Object.entries(rejected).map(([k, n]) => `${k}=${n}`).join(' ');
  return `${listings.length} listings, tradable buy=${counts.buy} sell=${counts.sell}` + (drops ? `, dropped ${drops}` : '');
}

/** True if the live executor has what it needs to trade against this listing. */
export function hasTradeInfo(l: Listing): boolean {
  return Boolean(l.tradeOfferUrl) && (l.intent === 'buy' || Boolean(l.itemId));
}

/** Derive the key<->metal rate from the key order book. Null if either side is empty. */
export function keyRateFromBook(keyListings: Listing[], f: ListingFilter): KeyRate | null {
  const book = tradable(keyListings, f).filter((l) => l.sku === KEY_SKU);
  const sells = book.filter((l) => l.intent === 'sell').map((l) => l.price.scrap);
  const buys = book.filter((l) => l.intent === 'buy').map((l) => l.price.scrap);
  if (!sells.length || !buys.length) return null;
  return { buy: Math.max(...buys), sell: Math.min(...sells) };
}

/**
 * Crossed-book arbitrage: every seller/buyer pair for one SKU where buying from one and selling
 * to the other nets at least `minProfitScrap`, after valuing any keys involved conservatively.
 * Most profitable first; equal profits put the cheaper purchase first. A trader is never paired
 * with themselves.
 *
 * The caller walks the list, so a pair it can't use (too dear, implausibly profitable) doesn't
 * hide the workable pairs behind it.
 */
export function findOpportunities(
  sku: string,
  listings: Listing[],
  rate: KeyRate,
  f: ListingFilter,
  minProfitScrap: number,
  /** Extra per-listing check, e.g. "we have its trade URL" or "not already traded". */
  usable: (l: Listing) => boolean = () => true,
): Opportunity[] {
  const book = tradable(listings, f).filter((l) => l.sku === sku && usable(l));
  const sells = book
    .filter((l) => l.intent === 'sell')
    .map((l) => ({ l, cost: costInScrap(l.price, rate) }))
    .sort((a, b) => a.cost - b.cost);
  const buys = book
    .filter((l) => l.intent === 'buy')
    .map((l) => ({ l, proceeds: proceedsInScrap(l.price, rate) }))
    .sort((a, b) => b.proceeds - a.proceeds);

  const pairs: Opportunity[] = [];
  const bestBuy = buys[0];
  if (!bestBuy) return pairs;
  for (const s of sells) {
    // Sellers only get dearer and buyers only get cheaper, so both loops can stop at the floor.
    if (bestBuy.proceeds - s.cost < minProfitScrap) break;
    for (const b of buys) {
      const profit = b.proceeds - s.cost;
      if (profit < minProfitScrap) break;
      if (b.l.steamId === s.l.steamId) continue;
      pairs.push({ sku, buyFrom: s.l, sellTo: b.l, costScrap: s.cost, proceedsScrap: b.proceeds, profitScrap: profit });
    }
  }
  return pairs.sort((x, y) => y.profitScrap - x.profitScrap || x.costScrap - y.costScrap);
}

/** The most profitable pair from `findOpportunities`, or null if the book isn't crossed. */
export function findOpportunity(
  sku: string,
  listings: Listing[],
  rate: KeyRate,
  f: ListingFilter,
  minProfitScrap: number,
  usable: (l: Listing) => boolean = () => true,
): Opportunity | null {
  return findOpportunities(sku, listings, rate, f, minProfitScrap, usable)[0] ?? null;
}
