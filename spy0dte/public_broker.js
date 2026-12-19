// Public.com as the vibe trader's broker (Dec 3, 2026): the same calls vibebot.js makes on RobinhoodBroker (rh.js), on Public's API
// (public.js). Options are addressed by their OSI symbol, which is also the "option_id" the flatten path passes around.
const { sleep } = require("./public");

const OPEN = ["NEW", "PENDING_NEW", "PARTIALLY_FILLED", "PENDING_REPLACE", "PENDING_CANCEL", "ACCEPTED", "QUEUED"];
const isOpt = (x) => x && x.instrument && String(x.instrument.type).toUpperCase() === "OPTION";
// vibebot.js reads status FILLED / CANCELLED / REJECTED, filledQuantity, averagePrice, rejectReason
function norm(o) {
  o = o || {};
  const s = String(o.status || "").toUpperCase();
  const status = ["QUEUED_CANCELLED", "EXPIRED", "REPLACED"].includes(s) ? "CANCELLED" : s;
  return { ...o, status, filledQuantity: String(o.filledQuantity ?? 0), averagePrice: String(o.averagePrice ?? 0), rejectReason: o.rejectReason || o.rejectionReason || "" };
}

class PublicBroker {
  constructor(api) { this.api = api; }
  async setup() { await this.api.portfolio(); return { account: String(this.api.accountId), type: "public", optionLevel: "" }; }
  async optionId(sym) { return sym; }
  async place(o) { return this.api.place(o); } // { symbol, side: BUY|SELL, type: LIMIT, qty, limit, openClose: OPEN|CLOSE } -> order id
  async order(id) { return norm(await this.api.order(id)); }
  async cancel(id) { return norm(await this.api.cancel(id)); }
  async optionsBuyingPower() { return this.api.optionsBuyingPower(); }
  async positionQty(sym) { return this.api.positionQty(sym); }
  async openOptionPositions() {
    const p = await this.api.portfolio();
    return ((p && p.positions) || []).filter((x) => isOpt(x) && Math.round(+x.quantity) !== 0).map((x) => ({ ...x, option_id: x.instrument.symbol, quantity: x.quantity }));
  }
  async openOptionOrders() {
    const p = await this.api.portfolio();
    return ((p && p.orders) || []).filter((o) => isOpt(o) && OPEN.includes(String(o.status).toUpperCase()));
  }
  async cancelAllOpen() {
    const open = await this.openOptionOrders();
    for (const o of open) { try { await this.api.cancel(o.orderId || o.id); } catch {} await sleep(200); }
    return open.length;
  }
  async optionBid(sym) {
    const q = (await this.api.quotes([sym], "OPTION"))[sym];
    if (!q || (q.outcome && q.outcome !== "SUCCESS")) return null;
    const bid = +q.bid;
    const ask = +q.ask;
    if (!(bid > 0) && !(ask > 0)) return null;
    return { bid: bid > 0 ? bid : 0, ask: ask > 0 ? ask : 0, last: +q.last || 0 };
  }
  async placeById({ option_id, side, qty, limit }) {
    return this.api.place({ symbol: option_id, side: String(side).toUpperCase(), type: "LIMIT", qty, limit, openClose: "CLOSE" });
  }
}

module.exports = { PublicBroker };
