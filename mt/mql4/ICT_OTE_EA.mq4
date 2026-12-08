//+------------------------------------------------------------------+
//| ICT_OTE_EA.mq4                                                    |
//| ICT Optimal Trade Entry, as a Configure My AI trading plan.       |
//|                                                                   |
//| REBUILT from docs/mt4/ict-ote-build-guide.md section 3 (the       |
//| original file was not available). Every input of the guide's      |
//| table is here with its default, and OnTick follows the guide's    |
//| "Logic on each tick" steps 1 to 6 in order.                       |
//|                                                                   |
//| What it does: in a trend (higher highs and higher lows above the  |
//| 50 EMA, or the mirror for sells) it draws a Fib on the latest     |
//| impulse leg and waits with ONE limit order at EntryFib (0.62).    |
//| The stop is just beyond the swing that started the leg and the    |
//| target is RewardRisk times the stop distance.                     |
//|                                                                   |
//| Every order, change and delete goes through cma_guard.mqh, so     |
//| the plan's limits, its stop switch and "ask me first" apply. This |
//| file never calls the terminal's own order functions.              |
//|                                                                   |
//| The `// RULE <id>` comments name the rule of the plan's rule set  |
//| (test/fixtures/mt_plans/ict_ote.json) each block implements, and  |
//| CmaStatsHit counts what each rule did for the backtest report.    |
//|                                                                   |
//| Put it on one chart per pair with the SAME MagicNumber: that is   |
//| how the trades-a-day limit is shared across pairs.                |
//|                                                                   |
//| NOT YET COMPILED by a real MetaEditor (docs/mt4-spikes.md: no     |
//| terminal was available when this was written).                    |
//+------------------------------------------------------------------+
#property strict
#property description "ICT Optimal Trade Entry: a limit order at the 0.62 retracement of the latest impulse leg, in the direction of the trend."

#include <cma_guard.mqh>
#include <cma_stats.mqh>

// No comment sits on an input's own line: under #property strict MT4 would
// show that comment in place of the input's name, and the guide tells the
// trader the names.

// --- Signal ---
// SwingStrength is the number of bars each side of a fractal.
input ENUM_TIMEFRAMES SignalTF          = PERIOD_M15;
input int             SwingStrength     = 3;
input int             LookbackBars      = 300;
input int             TrendEMAPeriod    = 50;

// --- OTE ---
// The entry zone runs from EntryFib to OTEDeepFib of the leg.
input double          EntryFib          = 0.62;
input double          OTEDeepFib        = 0.79;
input bool            RequireFVG        = false;
input double          MinLegPips        = 15;
input double          SLBufferPips      = 2;

// --- Risk ---
// MaxRiskPercent: the trade is skipped when its stop would cost more than
// this share of the balance. MaxTradesPerDay is shared by every chart with
// the same MagicNumber.
input double          RewardRisk        = 3;
input double          FixedLots         = 0.10;
input double          MaxRiskPercent    = 15;
input int             MaxTradesPerDay   = 3;
input double          MaxSpreadPips     = 3;

// --- Early exit ---
input bool            UseEarlyExit      = true;
input double          EarlyExitAtPct    = 75;
input int             StallBars         = 3;

// --- Sessions (broker server hours) ---
input bool            TradeLondon       = true;
input int             LondonStartHour   = 10;
input int             LondonEndHour     = 19;
input bool            TradeNewYork      = true;
input int             NewYorkStartHour  = 15;
input int             NewYorkEndHour    = 23;
input bool            NoFridays         = true;

// --- News ---
// NewsTimes: comma-separated server times, e.g.
// "2026.12.04 15:30, 2026.12.05 10:00".
input string          NewsTimes         = "";
input int             NewsMinutesBefore = 30;
input int             NewsMinutesAfter  = 30;

// --- Misc ---
// Use the same MagicNumber on every chart.
input int             MagicNumber       = 70500;
input double          SlippagePips      = 1;

#define OTE_NAME        "ICT_OTE_EA"
#define OTE_LEG_PREFIX  "ICTOTE_"
#define OTE_COMMENT     "ICT OTE"

// One impulse leg and the order drawn on it.
struct OteSetup
{
   int      dir;            // 1 buy, -1 sell
   double   start;          // price of the swing where the leg started
   datetime startTime;      // that swing's bar
   double   extreme;        // the leg's far end (high for buys, low for sells)
   int      extremeShift;   // the bar of the far end
   double   entry;
   double   sl;
   double   tp;
};

datetime OteLastBar       = 0;
string   OteStatus        = "starting";
int      OteTradesToday   = 0;
datetime OteNews[];
datetime OteClosedSeen    = 0;
// The last leg the owner was asked about (ask-first), so one leg is one
// question and not one every bar.
datetime OteAskedStart    = 0;
double   OteAskedExtreme  = 0;

//+------------------------------------------------------------------+
//| Small helpers                                                     |
//+------------------------------------------------------------------+

// A pip is ten points on a 5-digit (or 3-digit JPY) quote, one point on a
// 4-digit (or 2-digit JPY) quote.
double PipSize()
{
   if(Digits == 3 || Digits == 5) return Point * 10.0;
   return Point;
}

double Price(const double value)
{
   return NormalizeDouble(value, Digits);
}

double BarHigh(const int shift)  { return iHigh(Symbol(), SignalTF, shift); }
double BarLow(const int shift)   { return iLow(Symbol(), SignalTF, shift); }

// Highest high of `count` bars from `from` back in time.
double HighestHigh(const int count, const int from)
{
   int at = iHighest(Symbol(), SignalTF, MODE_HIGH, count, from);
   return at < 0 ? 0 : BarHigh(at);
}

double LowestLow(const int count, const int from)
{
   int at = iLowest(Symbol(), SignalTF, MODE_LOW, count, from);
   return at < 0 ? 0 : BarLow(at);
}

string TimeframeName(const int timeframe)
{
   int tf = timeframe == 0 ? Period() : timeframe;
   switch(tf)
   {
      case PERIOD_M1:  return "M1";
      case PERIOD_M5:  return "M5";
      case PERIOD_M15: return "M15";
      case PERIOD_M30: return "M30";
      case PERIOD_H1:  return "H1";
      case PERIOD_H4:  return "H4";
      case PERIOD_D1:  return "D1";
      case PERIOD_W1:  return "W1";
      case PERIOD_MN1: return "MN";
   }
   return "M" + IntegerToString(tf);
}

// Guide step 5: the terminal global variable that remembers a pending
// order's leg extreme, ICTOTE_<magic>_<ticket>.
string LegName(const int ticket)
{
   return OTE_LEG_PREFIX + IntegerToString(MagicNumber) + "_" + IntegerToString(ticket);
}

bool IsMine()
{
   return OrderMagicNumber() == MagicNumber && OrderSymbol() == Symbol();
}

// RULE slippage
int SlippagePoints()
{
   return (int)MathRound(SlippagePips * PipSize() / Point);
}

// Guide step 6: EA name, symbol, timeframe, trades today, status or block
// reason.
void ShowStatus()
{
   Comment(OTE_NAME, "\n",
           Symbol(), "  ", TimeframeName(SignalTF), "\n",
           "Trades today: ", OteTradesToday, " / ", MaxTradesPerDay, "\n",
           "Status: ", OteStatus);
}

//+------------------------------------------------------------------+
//| Sessions, Fridays, news (guide step 2)                            |
//+------------------------------------------------------------------+

bool InHours(const int hour, const int startHour, const int endHour)
{
   if(startHour == endHour) return false;
   if(startHour < endHour) return hour >= startHour && hour < endHour;
   return hour >= startHour || hour < endHour;      // a window over midnight
}

void ReadNewsTimes()
{
   ArrayResize(OteNews, 0);
   string parts[];
   int count = StringSplit(NewsTimes, StringGetCharacter(",", 0), parts);
   for(int i = 0; i < count; i++)
   {
      string text = StringTrimRight(StringTrimLeft(parts[i]));
      if(StringLen(text) == 0) continue;
      datetime when = StringToTime(text);
      if(when <= 0) continue;
      int used = ArraySize(OteNews);
      ArrayResize(OteNews, used + 1);
      OteNews[used] = when;
   }
}

bool InNewsWindow(const datetime now)
{
   for(int i = ArraySize(OteNews) - 1; i >= 0; i--)
      if(now >= OteNews[i] - NewsMinutesBefore * 60 && now <= OteNews[i] + NewsMinutesAfter * 60) return true;
   return false;
}

// Why no new order may be placed right now, or "". `rule` is the rule that
// blocks. `count` is true once per bar, so a rule is counted per bar it
// blocked and not per tick.
string BlockReason(string &rule, const bool count)
{
   datetime now = TimeCurrent();

   // RULE no_fridays
   if(NoFridays && TimeDayOfWeek(now) == 5)
   {
      rule = "no_fridays";
      if(count) CmaStatsHit("no_fridays", CMA_STATS_BLOCKED_BY);
      return "no trading on Fridays";
   }

   // RULE session_london
   bool london = TradeLondon && InHours(TimeHour(now), LondonStartHour, LondonEndHour);
   // RULE session_new_york
   bool newYork = TradeNewYork && InHours(TimeHour(now), NewYorkStartHour, NewYorkEndHour);
   if(!london && !newYork)
   {
      rule = "cancel_outside_sessions";
      if(count)
      {
         if(TradeLondon) CmaStatsHit("session_london", CMA_STATS_BLOCKED_BY);
         if(TradeNewYork) CmaStatsHit("session_new_york", CMA_STATS_BLOCKED_BY);
      }
      return "outside the London and New York sessions";
   }

   // RULE news
   if(InNewsWindow(now))
   {
      rule = "news";
      if(count) CmaStatsHit("news", CMA_STATS_BLOCKED_BY);
      return "inside a news window";
   }

   rule = "";
   return "";
}

//+------------------------------------------------------------------+
//| Orders of this chart                                              |
//+------------------------------------------------------------------+

// This chart's waiting limit order, or -1.
int PendingTicket()
{
   for(int i = OrdersTotal() - 1; i >= 0; i--)
   {
      if(!OrderSelect(i, SELECT_BY_POS, MODE_TRADES) || !IsMine()) continue;
      if(OrderType() == OP_BUYLIMIT || OrderType() == OP_SELLLIMIT) return OrderTicket();
   }
   return -1;
}

bool HasOpenTrade()
{
   for(int i = OrdersTotal() - 1; i >= 0; i--)
   {
      if(!OrderSelect(i, SELECT_BY_POS, MODE_TRADES) || !IsMine()) continue;
      if(OrderType() == OP_BUY || OrderType() == OP_SELL) return true;
   }
   return false;
}

// Guide step 5: the leg extreme is forgotten with its order.
bool DeletePending(const int ticket)
{
   if(!CmaOrderDelete(ticket)) return false;
   GlobalVariableDel(LegName(ticket));
   return true;
}

// Guide step 2: a trading block deletes this chart's pending orders. Open
// trades are not touched: they keep their stop and target.
void DeletePendingOrders(const string rule)
{
   int tickets[];
   int found = 0;
   for(int i = OrdersTotal() - 1; i >= 0; i--)
   {
      if(!OrderSelect(i, SELECT_BY_POS, MODE_TRADES) || !IsMine()) continue;
      if(OrderType() <= OP_SELL) continue;
      ArrayResize(tickets, found + 1);
      tickets[found] = OrderTicket();
      found++;
   }
   // RULE cancel_outside_sessions
   for(int j = 0; j < found; j++)
      if(DeletePending(tickets[j]) && rule == "cancel_outside_sessions") CmaStatsHit("cancel_outside_sessions", CMA_STATS_BLOCKED_BY);

   // An order still waiting for the owner's yes is withdrawn the same way.
   string asked = CmaPendingProposal(Symbol());
   if(asked != "") CmaProposalDrop(asked);
}

// Guide step 5, the tidy-up: a leg extreme whose order is gone (filled,
// deleted by hand, or deleted while the EA was off) is removed.
void ForgetStaleLegs()
{
   string prefix = OTE_LEG_PREFIX + IntegerToString(MagicNumber) + "_";
   for(int i = GlobalVariablesTotal() - 1; i >= 0; i--)
   {
      string name = GlobalVariableName(i);
      if(StringFind(name, prefix) != 0) continue;
      int ticket = (int)StringToInteger(StringSubstr(name, StringLen(prefix)));
      if(ticket > 0 && OrderSelect(ticket, SELECT_BY_TICKET) && OrderCloseTime() == 0 && OrderType() > OP_SELL) continue;
      GlobalVariableDel(name);
   }
}

// Counts the trades the stop and the target closed, for the report.
void CountClosedTrades()
{
   datetime newest = OteClosedSeen;
   for(int i = OrdersHistoryTotal() - 1; i >= 0; i--)
   {
      if(!OrderSelect(i, SELECT_BY_POS, MODE_HISTORY) || !IsMine()) continue;
      if(OrderType() > OP_SELL || OrderCloseTime() <= OteClosedSeen) continue;
      if(OrderCloseTime() > newest) newest = OrderCloseTime();
      double half = PipSize() / 2.0;
      // RULE stop
      if(StringFind(OrderComment(), "[sl]") >= 0 || (OrderStopLoss() > 0 && MathAbs(OrderClosePrice() - OrderStopLoss()) <= half))
         CmaStatsHit("stop", CMA_STATS_EXITED_BY);
      // RULE target
      else if(StringFind(OrderComment(), "[tp]") >= 0 || (OrderTakeProfit() > 0 && MathAbs(OrderClosePrice() - OrderTakeProfit()) <= half))
         CmaStatsHit("target", CMA_STATS_EXITED_BY);
   }
   OteClosedSeen = newest;
}

//+------------------------------------------------------------------+
//| Guide step 1: early exit                                          |
//+------------------------------------------------------------------+

// RULE early_exit
// Once price has been EarlyExitAtPct of the way from entry to target, and
// the last StallBars closed bars made no new high (buys) or low (sells),
// a trade that is in profit is closed.
void ManageEarlyExit()
{
   if(!UseEarlyExit || StallBars < 1) return;

   int tickets[];
   int found = 0;
   for(int i = OrdersTotal() - 1; i >= 0; i--)
   {
      if(!OrderSelect(i, SELECT_BY_POS, MODE_TRADES) || !IsMine()) continue;
      if(OrderType() != OP_BUY && OrderType() != OP_SELL) continue;
      ArrayResize(tickets, found + 1);
      tickets[found] = OrderTicket();
      found++;
   }

   for(int j = 0; j < found; j++)
   {
      if(!OrderSelect(tickets[j], SELECT_BY_TICKET) || OrderCloseTime() != 0) continue;
      int    dir   = OrderType() == OP_BUY ? 1 : -1;
      double entry = OrderOpenPrice();
      double tp    = OrderTakeProfit();
      double lots  = OrderLots();
      double gain  = OrderProfit() + OrderSwap() + OrderCommission();
      if(tp <= 0) continue;

      // The bars since the trade opened, oldest first: the ones before the
      // last StallBars, then the last StallBars themselves.
      int openShift = iBarShift(Symbol(), SignalTF, OrderOpenTime());
      int before    = openShift - StallBars;
      if(before < 1) continue;

      double level  = entry + (tp - entry) * EarlyExitAtPct / 100.0;
      double best   = dir > 0 ? HighestHigh(before, StallBars + 1) : LowestLow(before, StallBars + 1);
      double recent = dir > 0 ? HighestHigh(StallBars, 1) : LowestLow(StallBars, 1);
      if(best <= 0 || recent <= 0) continue;

      bool reached = dir > 0 ? best >= level : best <= level;
      bool stalled = dir > 0 ? recent <= best : recent >= best;
      if(!reached || !stalled) continue;
      if(gain <= 0) continue;                       // only ever closes in profit

      RefreshRates();
      if(CmaOrderClose(tickets[j], lots, dir > 0 ? Bid : Ask, SlippagePoints()))
         CmaStatsHit("early_exit", CMA_STATS_EXITED_BY);
   }
}

//+------------------------------------------------------------------+
//| Guide step 4: risk cap and the broker's stop level                |
//+------------------------------------------------------------------+

// RULE lots
// What the stop would cost: stop distance / MODE_TICKSIZE * MODE_TICKVALUE
// * lots. False when that is more than MaxRiskPercent of the balance, and
// false when the broker gives no tick value (nothing can be worked out, so
// nothing is sent).
bool RiskAllowed(const double stopDistance, const double lots)
{
   double tickSize  = MarketInfo(Symbol(), MODE_TICKSIZE);
   double tickValue = MarketInfo(Symbol(), MODE_TICKVALUE);
   if(tickSize <= 0 || tickValue <= 0 || stopDistance <= 0) return false;
   double cost = stopDistance / tickSize * tickValue * lots;
   return cost <= AccountBalance() * MaxRiskPercent / 100.0;
}

// A limit order must sit at least MODE_STOPLEVEL points from the market,
// and its stop and target at least that far from the entry.
bool StopLevelAllows(const int dir, const double entry, const double sl, const double tp)
{
   double gap = MarketInfo(Symbol(), MODE_STOPLEVEL) * Point;
   RefreshRates();
   double fromMarket = dir > 0 ? Ask - entry : entry - Bid;
   if(fromMarket <= 0 || fromMarket < gap) return false;
   if(MathAbs(entry - sl) < gap || MathAbs(tp - entry) < gap) return false;
   return true;
}

//+------------------------------------------------------------------+
//| The setup                                                         |
//+------------------------------------------------------------------+

// A fractal: the bar's high is above the highs of SwingStrength bars each
// side (dir 1), or its low below their lows (dir -1). Only closed bars.
bool IsSwing(const int shift, const int dir)
{
   double here = dir > 0 ? BarHigh(shift) : BarLow(shift);
   for(int k = 1; k <= SwingStrength; k++)
   {
      double newer = dir > 0 ? BarHigh(shift - k) : BarLow(shift - k);
      double older = dir > 0 ? BarHigh(shift + k) : BarLow(shift + k);
      if(dir > 0 && (newer >= here || older > here)) return false;
      if(dir < 0 && (newer <= here || older < here)) return false;
   }
   return true;
}

// RULE stop
// RULE target
// The order's three prices for a leg: entry at EntryFib back from the
// extreme, stop SLBufferPips beyond the swing where the leg started,
// target RewardRisk times the stop distance.
void LegPrices(OteSetup &setup)
{
   setup.entry = Price(setup.extreme - EntryFib * (setup.extreme - setup.start));
   setup.sl    = Price(setup.start - setup.dir * SLBufferPips * PipSize());
   setup.tp    = Price(setup.entry + setup.dir * RewardRisk * MathAbs(setup.entry - setup.sl));
}

// Has price already come back to the entry since the leg's extreme? Then
// the retracement the order waits for has already happened.
bool EntryTouched(const OteSetup &setup)
{
   RefreshRates();
   if(setup.dir > 0 && Ask <= setup.entry) return true;
   if(setup.dir < 0 && Bid >= setup.entry) return true;
   if(setup.extremeShift < 1) return false;
   // The bars after the extreme, the forming one included.
   double back = setup.dir > 0 ? LowestLow(setup.extremeShift, 0) : HighestHigh(setup.extremeShift, 0);
   if(back <= 0) return false;
   return setup.dir > 0 ? back <= setup.entry : back >= setup.entry;
}

// A fair value gap inside the leg that overlaps the entry zone (EntryFib
// to OTEDeepFib): three bars in a row where the newest and the oldest do
// not overlap.
bool LegHasFvg(const OteSetup &setup, const int startShift)
{
   double zoneNear = setup.extreme - EntryFib * (setup.extreme - setup.start);
   double zoneDeep = setup.extreme - OTEDeepFib * (setup.extreme - setup.start);
   double zoneLow  = MathMin(zoneNear, zoneDeep);
   double zoneHigh = MathMax(zoneNear, zoneDeep);
   for(int i = setup.extremeShift + 1; i + 1 <= startShift; i++)
   {
      double gapLow, gapHigh;
      if(setup.dir > 0) { gapLow = BarHigh(i + 1); gapHigh = BarLow(i - 1); }
      else              { gapLow = BarHigh(i - 1); gapHigh = BarLow(i + 1); }
      if(gapHigh <= gapLow) continue;
      if(gapLow <= zoneHigh && gapHigh >= zoneLow) return true;
   }
   return false;
}

// Looks for a new setup on closed bars. `why` says what was missing.
bool FindSetup(OteSetup &setup, string &why)
{
   int bars = iBars(Symbol(), SignalTF);
   int last = MathMin(LookbackBars, bars - SwingStrength - 1);

   // RULE trend
   // The two latest swing highs and swing lows inside LookbackBars.
   double highs[2], lows[2];
   int    highAt[2], lowAt[2];
   int    nHighs = 0, nLows = 0;
   for(int i = SwingStrength + 1; i <= last && (nHighs < 2 || nLows < 2); i++)
   {
      if(nHighs < 2 && IsSwing(i, 1))  { highs[nHighs] = BarHigh(i); highAt[nHighs] = i; nHighs++; }
      if(nLows < 2 && IsSwing(i, -1))  { lows[nLows] = BarLow(i);    lowAt[nLows] = i;   nLows++; }
   }
   if(nHighs < 2 || nLows < 2) { why = "not enough swings yet"; return false; }

   // Higher highs and higher lows for buys, lower highs and lower lows
   // for sells.
   bool up   = highs[0] > highs[1] && lows[0] > lows[1];
   bool down = highs[0] < highs[1] && lows[0] < lows[1];
   if(!up && !down) { why = "no trend (the swings are mixed)"; return false; }

   // Confirmed by price on the correct side of the EMA.
   double ema   = iMA(Symbol(), SignalTF, TrendEMAPeriod, 0, MODE_EMA, PRICE_CLOSE, 1);
   double close = iClose(Symbol(), SignalTF, 1);
   if((up && close <= ema) || (down && close >= ema))
   {
      CmaStatsHit("trend", CMA_STATS_BLOCKED_BY);
      why = "price is on the wrong side of the " + IntegerToString(TrendEMAPeriod) + " EMA";
      return false;
   }

   // RULE ote_entry
   // The latest impulse leg: from the latest swing low to the highest high
   // since it (buys), or from the latest swing high to the lowest low
   // since it (sells).
   int startShift  = up ? lowAt[0] : highAt[0];
   setup.dir       = up ? 1 : -1;
   setup.start     = up ? lows[0] : highs[0];
   setup.startTime = iTime(Symbol(), SignalTF, startShift);
   int legBars     = startShift - 1;                              // bars 1 .. startShift - 1
   if(legBars < 1) { why = "the leg has no bars yet"; return false; }
   setup.extremeShift = up ? iHighest(Symbol(), SignalTF, MODE_HIGH, legBars, 1)
                           : iLowest(Symbol(), SignalTF, MODE_LOW, legBars, 1);
   if(setup.extremeShift < 1) { why = "the leg has no bars yet"; return false; }
   setup.extreme = up ? BarHigh(setup.extremeShift) : BarLow(setup.extremeShift);

   // The leg is broken once price has gone back through its start.
   double through = up ? LowestLow(startShift, 0) : HighestHigh(startShift, 0);
   if(up ? through < setup.start : through > setup.start) { why = "the latest leg is broken"; return false; }

   if(MathAbs(setup.extreme - setup.start) < MinLegPips * PipSize())
   {
      why = "the leg is shorter than " + DoubleToString(MinLegPips, 1) + " pips";
      return false;
   }
   if(RequireFVG && !LegHasFvg(setup, startShift)) { why = "no fair value gap in the entry zone"; return false; }

   LegPrices(setup);
   if(EntryTouched(setup)) { why = "price already came back to the entry"; return false; }
   return true;
}

//+------------------------------------------------------------------+
//| Guide step 3: a pending order that already exists                 |
//+------------------------------------------------------------------+

// RULE ote_entry
void ManagePending(const int ticket)
{
   if(!OrderSelect(ticket, SELECT_BY_TICKET) || OrderCloseTime() != 0) return;

   OteSetup setup;
   setup.dir       = OrderType() == OP_BUYLIMIT ? 1 : -1;
   setup.entry     = OrderOpenPrice();
   setup.sl        = OrderStopLoss();
   setup.tp        = OrderTakeProfit();
   setup.startTime = 0;
   // The stop sits SLBufferPips beyond the swing where the leg started, so
   // that swing is read back from the stop.
   setup.start     = setup.sl + setup.dir * SLBufferPips * PipSize();
   double   lots   = OrderLots();
   datetime placed = OrderOpenTime();

   // Guide step 5. An order with no remembered extreme (placed after the
   // owner said yes, or the terminal lost its variables) gets it back from
   // the order's own prices: entry = extreme - EntryFib * (extreme - start).
   string name = LegName(ticket);
   double extreme;
   if(GlobalVariableCheck(name)) extreme = GlobalVariableGet(name);
   else
   {
      extreme = EntryFib < 1.0 ? (setup.entry - EntryFib * setup.start) / (1.0 - EntryFib) : setup.entry;
      GlobalVariableSet(name, extreme);
   }

   int since = iBarShift(Symbol(), SignalTF, placed);            // closed bars since the order was placed
   if(since < 1)
   {
      OteStatus = "order waiting at " + DoubleToString(setup.entry, Digits);
      return;
   }

   // Leg broken: price went back through the swing where the leg started.
   double through = setup.dir > 0 ? LowestLow(since + 1, 0) : HighestHigh(since + 1, 0);
   if(through > 0 && (setup.dir > 0 ? through < setup.start : through > setup.start))
   {
      if(DeletePending(ticket)) OteStatus = "order deleted: its leg was broken";
      else                      OteStatus = "could not delete the order: " + CmaLastReason();
      return;
   }

   // Has the leg extended: a new high (buys) or low (sells) since the
   // order was placed?
   int newAt = setup.dir > 0 ? iHighest(Symbol(), SignalTF, MODE_HIGH, since, 1)
                             : iLowest(Symbol(), SignalTF, MODE_LOW, since, 1);
   double newExtreme = newAt < 1 ? extreme : (setup.dir > 0 ? BarHigh(newAt) : BarLow(newAt));
   bool extended = setup.dir > 0 ? newExtreme > extreme + Point / 2.0 : newExtreme < extreme - Point / 2.0;

   // BUG 1 in the guide, "Pending order deleted every bar": the first
   // version scanned for a setup again on every bar and deleted the order
   // when the scan came out slightly different, so it only ever took one
   // trade. There is NO re-scan here. A leg that is not broken and has not
   // extended keeps its order exactly as it is.
   if(!extended)
   {
      OteStatus = "order waiting at " + DoubleToString(setup.entry, Digits) + " (leg intact)";
      return;
   }

   // BUG 2 in the guide, "Order deleted when the leg extended a little":
   // the order is RE-ANCHORED, not deleted. The Fib is redrawn from the
   // same starting swing to the new extreme and the entry is moved with a
   // modify. It is deleted in two cases only: the new entry has already
   // been touched, or the risk check fails.
   setup.extreme      = newExtreme;
   setup.extremeShift = newAt;
   LegPrices(setup);

   if(EntryTouched(setup))
   {
      if(DeletePending(ticket)) OteStatus = "order deleted: the leg extended and price already came back to the new entry";
      else                      OteStatus = "could not delete the order: " + CmaLastReason();
      return;
   }
   // RULE lots
   // Guide step 4: the risk cap is checked before every modification too.
   if(!RiskAllowed(MathAbs(setup.entry - setup.sl), lots))
   {
      CmaStatsHit("lots", CMA_STATS_BLOCKED_BY);
      if(DeletePending(ticket)) OteStatus = "order deleted: after the leg extended its stop would cost more than " + DoubleToString(MaxRiskPercent, 1) + "% of balance";
      else                      OteStatus = "could not delete the order: " + CmaLastReason();
      return;
   }
   // Too close to the market for the broker to take the move: the order
   // stays where it is and the move is tried again on the next bar.
   if(!StopLevelAllows(setup.dir, setup.entry, setup.sl, setup.tp))
   {
      OteStatus = "order waiting: the new entry is inside the broker's stop level";
      return;
   }

   if(CmaOrderModify(ticket, setup.entry, setup.sl, setup.tp, 0))
   {
      GlobalVariableSet(name, newExtreme);
      OteStatus = "order moved to " + DoubleToString(setup.entry, Digits) + " (leg extended)";
   }
   else OteStatus = "order kept, could not move it: " + CmaLastReason();
}

//+------------------------------------------------------------------+
//| Guide step 3: once per new bar                                    |
//+------------------------------------------------------------------+

void EvaluateSetup()
{
   ForgetStaleLegs();

   // A pending order exists: keep it, re-anchor it, or (two cases) delete
   // it. Never look for another setup over it.
   int ticket = PendingTicket();
   if(ticket > 0)
   {
      ManagePending(ticket);
      return;
   }

   // One trade per pair at a time: without this the same leg would be
   // traded again as soon as price came back above its entry.
   if(HasOpenTrade())
   {
      OteStatus = "a trade is open on this pair";
      return;
   }
   // Ask-first: an order is waiting for the owner's yes or no.
   if(CmaPendingProposal(Symbol()) != "")
   {
      OteStatus = "waiting for your answer on an order";
      return;
   }
   // The plan is stopped, its limits ran out or a loss limit was reached.
   if(CmaHalted())
   {
      OteStatus = "stopped: " + CmaLastReason();
      return;
   }

   OteSetup setup;
   string why = "";
   if(!FindSetup(setup, why))
   {
      OteStatus = "no setup: " + why;
      return;
   }
   CmaStatsHit("ote_entry", CMA_STATS_SIGNAL_SEEN);

   // RULE daily_limit
   // Trades opened since server midnight plus pending orders, on every
   // pair, by MagicNumber.
   if(CmaOrdersToday(MagicNumber) >= MaxTradesPerDay)
   {
      CmaStatsHit("daily_limit", CMA_STATS_BLOCKED_BY);
      OteStatus = "daily limit reached (" + IntegerToString(MaxTradesPerDay) + " trades)";
      return;
   }

   // RULE spread
   RefreshRates();
   if((Ask - Bid) / PipSize() > MaxSpreadPips)
   {
      CmaStatsHit("spread", CMA_STATS_BLOCKED_BY);
      OteStatus = "spread is above " + DoubleToString(MaxSpreadPips, 1) + " pips";
      return;
   }

   // RULE lots
   // Guide step 4: fixed lots, and the trade is skipped when its stop
   // would cost more than MaxRiskPercent of balance.
   if(!RiskAllowed(MathAbs(setup.entry - setup.sl), FixedLots))
   {
      CmaStatsHit("lots", CMA_STATS_BLOCKED_BY);
      OteStatus = "skipped: the stop would cost more than " + DoubleToString(MaxRiskPercent, 1) + "% of balance";
      return;
   }
   if(!StopLevelAllows(setup.dir, setup.entry, setup.sl, setup.tp))
   {
      OteStatus = "skipped: the order would be inside the broker's stop level";
      return;
   }

   // Ask-first: the owner was already asked about this very leg and did
   // not say yes. One leg is one question.
   if(setup.startTime == OteAskedStart && MathAbs(setup.extreme - OteAskedExtreme) < Point / 2.0)
   {
      OteStatus = "already asked about this setup, waiting for the next one";
      return;
   }

   // RULE ote_entry
   // RULE slippage
   int placed = CmaOrderSend(setup.dir > 0 ? OP_BUYLIMIT : OP_SELLLIMIT, FixedLots, setup.entry, SlippagePoints(),
                             setup.sl, setup.tp, OTE_COMMENT, MagicNumber, 0, clrNONE,
                             "ote_entry,trend,stop,target,lots");
   if(placed == CMA_ORDER_PENDING)
   {
      OteAskedStart   = setup.startTime;
      OteAskedExtreme = setup.extreme;
      OteStatus = "asked you about a " + (setup.dir > 0 ? "buy" : "sell") + " limit at " + DoubleToString(setup.entry, Digits);
      return;
   }
   if(placed == CMA_ORDER_REFUSED)
   {
      OteStatus = "order not placed: " + CmaLastReason();
      return;
   }

   // Guide step 5: remember the leg extreme with the order.
   GlobalVariableSet(LegName(placed), setup.extreme);
   CmaStatsHit("ote_entry", CMA_STATS_ENTERED);
   OteStatus = (setup.dir > 0 ? "buy" : "sell") + " limit placed at " + DoubleToString(setup.entry, Digits);
}

//+------------------------------------------------------------------+
//| Program                                                           |
//+------------------------------------------------------------------+

int OnInit()
{
   if(EntryFib <= 0 || EntryFib >= 1 || OTEDeepFib <= 0 || OTEDeepFib >= 1 || SwingStrength < 1 || LookbackBars < 10 ||
      TrendEMAPeriod < 1 || RewardRisk <= 0 || FixedLots <= 0 || MagicNumber == 0)
   {
      Print(OTE_NAME, ": an input is out of range");
      return INIT_PARAMETERS_INCORRECT;
   }
   CmaInit(MagicNumber);
   CmaStatsInit();
   ReadNewsTimes();
   OteLastBar     = 0;
   OteClosedSeen  = TimeCurrent();
   OteAskedStart  = 0;
   OteStatus      = "starting";
   OteTradesToday = CmaOrdersToday(MagicNumber);
   ForgetStaleLegs();
   ShowStatus();
   return INIT_SUCCEEDED;
}

void OnDeinit(const int reason)
{
   CmaStatsWrite();
   Comment("");
}

void OnTick()
{
   CmaHeartbeat();                                   // no-op in the tester

   datetime bar = iTime(Symbol(), SignalTF, 0);
   bool newBar  = bar != OteLastBar;
   if(newBar) OteLastBar = bar;

   // Step 1: early-exit management, once per new bar. It runs before the
   // trading block, so an open trade is looked after on a Friday too.
   if(newBar)
   {
      CountClosedTrades();
      ManageEarlyExit();
   }

   // Step 2: trading block. Pending orders go, open trades keep their
   // stop and target, and nothing else happens on this tick.
   string rule = "";
   string blocked = BlockReason(rule, newBar);
   if(blocked != "")
   {
      DeletePendingOrders(rule);
      OteStatus = "blocked: " + blocked;
      if(newBar) OteTradesToday = CmaOrdersToday(MagicNumber);
      ShowStatus();
      return;
   }

   // Step 3: evaluate a setup, once per new bar (steps 4 and 5 are inside).
   if(newBar)
   {
      if(iBars(Symbol(), SignalTF) < TrendEMAPeriod + 2 * SwingStrength + 10) OteStatus = "waiting for price history";
      else EvaluateSetup();
      OteTradesToday = CmaOrdersToday(MagicNumber);
   }

   // Step 6: chart comment.
   ShowStatus();
}
