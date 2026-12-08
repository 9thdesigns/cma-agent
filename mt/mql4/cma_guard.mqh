//+------------------------------------------------------------------+
//| cma_guard.mqh                                                     |
//| The in-terminal order guard for a Configure My AI trading plan.   |
//|                                                                   |
//| A plan's EA never calls OrderSend itself. It calls CmaOrderSend,  |
//| and the guard decides, from limits the plan's owner set, whether  |
//| the order may go to the broker:                                   |
//|                                                                   |
//|   int  OnInit()  { CmaInit(MagicNumber); ... }                    |
//|   void OnTick()  { CmaHeartbeat(); if(CmaHalted()) return; ...    |
//|      int ticket = CmaOrderSend(OP_BUYLIMIT, lots, entry, slip,    |
//|                                sl, tp, "plan", MagicNumber);      |
//|      if(ticket == CMA_ORDER_PENDING) ...  // waiting for a yes    |
//|      if(ticket == CMA_ORDER_REFUSED) Print(CmaLastReason());      |
//|                                                                   |
//| The limits are in MQL4\Files\cma\limits.txt, written by the       |
//| companion on this machine every minute:                           |
//|                                                                   |
//|   schema=cma.limits/1                                             |
//|   [account]            ceilings across every plan on the account  |
//|   kill=0                                                          |
//|   max_lots_open_total=1.00                                        |
//|   max_daily_loss_pct_total=5.00                                   |
//|   [plan:70500]         one section per plan, named by its magic   |
//|   kill=0                                                          |
//|   expires_epoch=1765000000                                        |
//|   max_lots_per_order=0.10                                         |
//|   max_open_positions=2                                            |
//|   max_orders_per_day=3                                            |
//|   max_daily_loss_pct=3.00                                         |
//|   require_stop_loss=1                                             |
//|   symbols=EURUSD,GBPUSD                                           |
//|   allow_short=1                                                   |
//|   confirm=1                                                       |
//|   confirm_timeout_s=600                                           |
//|   confirm_default=skip                                            |
//|   max_slippage_points=10                                          |
//|                                                                   |
//| It FAILS CLOSED. No file, a file it cannot read, no section for   |
//| this plan, a missing number (read as 0, which allows nothing), a  |
//| kill, or an expires_epoch in the past: every one of them refuses  |
//| the order with a reason. The companion pushes expires_epoch       |
//| forward each minute, so a companion that has died means no new    |
//| orders within a few minutes.                                      |
//|                                                                   |
//| A plan runs on several charts (one per pair) with ONE magic       |
//| number, so everything counted "per plan" is counted by magic      |
//| across all symbols.                                               |
//|                                                                   |
//| Closing a trade, deleting a pending order and tightening a stop   |
//| only take risk away. They are never refused for a kill or an      |
//| expiry and never held for a confirmation.                         |
//|                                                                   |
//| In the Strategy Tester there is no companion and no limits file,  |
//| so there the guard reads the CmaTest* inputs below instead and    |
//| touches no file and no global variable.                           |
//|                                                                   |
//| NOT YET COMPILED by a real MetaEditor (docs/mt4-spikes.md: no     |
//| terminal was available when this was written).                    |
//+------------------------------------------------------------------+
#property strict

#ifndef CMA_GUARD_MQH
#define CMA_GUARD_MQH

#define CMA_GUARD_FOLDER      "cma"
#define CMA_LIMITS_FILE       "cma\\limits.txt"
#define CMA_LIMITS_SCHEMA     "cma.limits/1"
#define CMA_PROPOSALS_FOLDER  "cma\\proposals"
#define CMA_PROPOSAL_SCHEMA   "cma.proposal/1"
// The owner's answers come back as files the companion writes; what came
// of each one goes out the same way (docs/mt4/mt4-brief-v2.md 4.5).
#define CMA_ANSWERS_FOLDER    "cma\\answers"
#define CMA_ANSWER_SCHEMA     "cma.answer/1"
#define CMA_RESULTS_FOLDER    "cma\\confirm_results"
#define CMA_RESULT_SCHEMA     "cma.confirm_result/1"
// "Go ahead when nobody answers" waits this much past the deadline for the
// server's own answer, which wins when it arrives in time.
#define CMA_EXECUTE_GRACE     90
// What CmaOrderSend gives back when no ticket was opened.
#define CMA_ORDER_REFUSED     -1     // not sent; CmaLastReason() says why
#define CMA_ORDER_PENDING     -2     // written as a proposal, waiting for the owner
// The limits file is read again when the copy in memory is this old.
#define CMA_RELOAD_SECONDS    2
#define CMA_BEAT_SECONDS      5
#define CMA_MAX_PROPOSALS     16
#define CMA_LOT_EPSILON       0.0000001

// Used ONLY in the Strategy Tester, where there is no limits file. Here,
// and only here, 0 means "no limit": a backtest of a plan with no cap set
// must still run. On a chart these inputs are ignored and limits.txt rules.
input string CmaTestNote             = "--- guard limits, Strategy Tester only ---";
input double CmaTestMaxLotsPerOrder  = 0;
input int    CmaTestMaxOpenPositions = 0;
input int    CmaTestMaxOrdersPerDay  = 0;
input double CmaTestMaxDailyLossPct  = 0;
input bool   CmaTestRequireStopLoss  = true;
input bool   CmaTestAllowShort       = true;

int      CmaMagic          = 0;
bool     CmaReady          = false;
string   CmaReason         = "";
datetime CmaBeatAt         = 0;
string   CmaNoteText       = "";
datetime CmaNoteAt         = 0;

// The limits as last read. Everything starts closed and is closed again
// before each read, so a line that is missing stays a refusal.
bool     CmaLimitsOk       = false;
string   CmaLimitsError    = "limits not read yet";
datetime CmaLimitsReadAt   = 0;
bool     CmaAccountSeen    = false;
bool     CmaPlanSeen       = false;
int      CmaAccKill        = 1;
double   CmaAccMaxLots     = 0;
double   CmaAccMaxLossPct  = 0;
int      CmaKill           = 1;
long     CmaExpires        = 0;
double   CmaMaxLots        = 0;
int      CmaMaxOpen        = 0;
int      CmaMaxPerDay      = 0;
double   CmaMaxLossPct     = 0;
int      CmaRequireSL      = 1;
int      CmaAllowShort     = 0;
int      CmaConfirm        = 1;
int      CmaConfirmTimeout = 600;
string   CmaConfirmDefault = "skip";
int      CmaMaxSlippage    = 0;
string   CmaSymbols        = "";

// Orders waiting for the owner's answer (confirm=1). Kept in memory by the
// chart that proposed them; the file in cma\proposals is what the companion
// ships to the server.
string   CmaPropIds[];
string   CmaPropSymbols[];
int      CmaPropCmds[];
double   CmaPropLots[];
double   CmaPropPrices[];
double   CmaPropSLs[];
double   CmaPropTPs[];
long     CmaPropDeadlines[];
string   CmaPropComments[];
datetime CmaPropExpirations[];
int      CmaPropUsed       = 0;
int      CmaPropSeq        = 0;

string CmaTrim(const string text)
{
   return StringTrimRight(StringTrimLeft(text));
}

// The machine's clock as a Unix time, which is what the companion writes
// into expires_epoch.
long CmaNow()
{
   return (long)TimeGMT();
}

string CmaLastReason()
{
   return CmaReason;
}

void CmaInit(const int magic)
{
   CmaMagic        = magic;
   CmaReady        = true;
   CmaReason       = "";
   CmaBeatAt       = 0;
   CmaLimitsOk     = false;
   CmaLimitsError  = "limits not read yet";
   CmaLimitsReadAt = 0;
   CmaPropUsed     = 0;
   ArrayResize(CmaPropIds, 0);
   ArrayResize(CmaPropSymbols, 0);
   ArrayResize(CmaPropCmds, 0);
   ArrayResize(CmaPropLots, 0);
   ArrayResize(CmaPropPrices, 0);
   ArrayResize(CmaPropSLs, 0);
   ArrayResize(CmaPropTPs, 0);
   ArrayResize(CmaPropDeadlines, 0);
   ArrayResize(CmaPropComments, 0);
   ArrayResize(CmaPropExpirations, 0);
   if(IsTesting()) return;
   FolderCreate(CMA_GUARD_FOLDER);
   FolderCreate(CMA_PROPOSALS_FOLDER);
}

// The plan's last action, for the bridge to report: one line,
// "<unix time>|<text>", in cma\last_<magic>.txt. The same text is not
// written again within a minute, so an EA that asks every tick and is
// refused every tick does not write a file every tick.
void CmaNote(const string text)
{
   if(IsTesting() || CmaMagic == 0) return;
   datetime now = TimeLocal();
   if(text == CmaNoteText && now - CmaNoteAt < 60) return;
   CmaNoteText = text;
   CmaNoteAt   = now;
   Print("cma_guard: ", text);
   int handle = FileOpen(CMA_GUARD_FOLDER + "\\last_" + IntegerToString(CmaMagic) + ".txt", FILE_WRITE | FILE_TXT | FILE_ANSI);
   if(handle == INVALID_HANDLE) return;
   FileWriteString(handle, IntegerToString(CmaNow()) + "|" + text + "\r\n");
   FileClose(handle);
}

// Tells the bridge this chart's EA is alive: a terminal global variable
// CMA_HB_<magic>_<symbol> holding the time. No file. It only moves when
// the EA gets a tick, so on a closed market it stands still; the bridge's
// own heartbeat is the one that says the terminal is up.
void CmaHeartbeat()
{
   if(IsTesting()) return;
   datetime now = TimeLocal();
   if(now - CmaBeatAt < CMA_BEAT_SECONDS) return;
   CmaBeatAt = now;
   GlobalVariableSet("CMA_HB_" + IntegerToString(CmaMagic) + "_" + Symbol(), (double)CmaNow());
}

void CmaLimitsClose()
{
   CmaLimitsOk       = false;
   CmaAccountSeen    = false;
   CmaPlanSeen       = false;
   CmaAccKill        = 1;
   CmaAccMaxLots     = 0;
   CmaAccMaxLossPct  = 0;
   CmaKill           = 1;
   CmaExpires        = 0;
   CmaMaxLots        = 0;
   CmaMaxOpen        = 0;
   CmaMaxPerDay      = 0;
   CmaMaxLossPct     = 0;
   CmaRequireSL      = 1;
   CmaAllowShort     = 0;
   CmaConfirm        = 1;
   CmaConfirmTimeout = 600;
   CmaConfirmDefault = "skip";
   CmaMaxSlippage    = 0;
   CmaSymbols        = "";
}

// Reads limits.txt: the [account] section and this plan's own section.
// False, with CmaLimitsError set, when the file cannot be trusted.
bool CmaLoadLimits()
{
   CmaLimitsClose();
   CmaLimitsReadAt = TimeLocal();

   int handle = FileOpen(CMA_LIMITS_FILE, FILE_READ | FILE_TXT | FILE_ANSI | FILE_SHARE_READ | FILE_SHARE_WRITE);
   if(handle == INVALID_HANDLE)
   {
      CmaLimitsError = "the limits file is missing or cannot be read";
      return false;
   }

   string schema  = "";
   string section = "";
   string mine    = "plan:" + IntegerToString(CmaMagic);
   while(!FileIsEnding(handle))
   {
      string line = CmaTrim(FileReadString(handle));
      if(StringLen(line) == 0) continue;
      ushort first = StringGetCharacter(line, 0);
      if(first == ';' || first == '#') continue;
      if(first == '[')
      {
         int end = StringFind(line, "]");
         section = end > 1 ? StringSubstr(line, 1, end - 1) : "?";
         if(section == "account") CmaAccountSeen = true;
         if(section == mine)      CmaPlanSeen    = true;
         continue;
      }
      int eq = StringFind(line, "=");
      if(eq <= 0) continue;
      string key   = CmaTrim(StringSubstr(line, 0, eq));
      string value = CmaTrim(StringSubstr(line, eq + 1));

      if(section == "")
      {
         if(key == "schema") schema = value;
      }
      else if(section == "account")
      {
         if(key == "kill")                          CmaAccKill       = (int)StringToInteger(value);
         else if(key == "max_lots_open_total")      CmaAccMaxLots    = StringToDouble(value);
         else if(key == "max_daily_loss_pct_total") CmaAccMaxLossPct = StringToDouble(value);
      }
      else if(section == mine)
      {
         if(key == "kill")                     CmaKill           = (int)StringToInteger(value);
         else if(key == "expires_epoch")       CmaExpires        = StringToInteger(value);
         else if(key == "max_lots_per_order")  CmaMaxLots        = StringToDouble(value);
         else if(key == "max_open_positions")  CmaMaxOpen        = (int)StringToInteger(value);
         else if(key == "max_orders_per_day")  CmaMaxPerDay      = (int)StringToInteger(value);
         else if(key == "max_daily_loss_pct")  CmaMaxLossPct     = StringToDouble(value);
         else if(key == "require_stop_loss")   CmaRequireSL      = (int)StringToInteger(value);
         else if(key == "symbols")             CmaSymbols        = value;
         else if(key == "allow_short")         CmaAllowShort     = (int)StringToInteger(value);
         else if(key == "confirm")             CmaConfirm        = (int)StringToInteger(value);
         else if(key == "confirm_timeout_s")   CmaConfirmTimeout = (int)StringToInteger(value);
         else if(key == "confirm_default")     CmaConfirmDefault = value;
         else if(key == "max_slippage_points") CmaMaxSlippage    = (int)StringToInteger(value);
      }
   }
   FileClose(handle);

   if(schema != CMA_LIMITS_SCHEMA)
   {
      CmaLimitsClose();
      CmaLimitsError = "the limits file is not one this guard understands";
      return false;
   }
   if(!CmaAccountSeen)
   {
      CmaLimitsClose();
      CmaLimitsError = "the limits file has no account section";
      return false;
   }
   if(!CmaPlanSeen)
   {
      CmaLimitsClose();
      CmaLimitsError = "the limits file has no section for this plan";
      return false;
   }
   // Anything but a plain 0 is "ask first": an unreadable value must not
   // turn confirmation off.
   if(CmaConfirmDefault != "execute") CmaConfirmDefault = "skip";
   if(CmaConfirmTimeout <= 0) CmaConfirmTimeout = 600;
   CmaLimitsOk    = true;
   CmaLimitsError = "";
   return true;
}

bool CmaLimitsFresh()
{
   if(TimeLocal() - CmaLimitsReadAt >= CMA_RELOAD_SECONDS || CmaLimitsReadAt == 0) CmaLoadLimits();
   return CmaLimitsOk;
}

// Server midnight: the day the plan's "per day" limits count from.
datetime CmaDayStart()
{
   datetime now = TimeCurrent();
   return now - (now % 86400);
}

// Open trades and pending orders of this magic, on every symbol.
int CmaCountOpen(const int magic)
{
   int count = 0;
   for(int i = OrdersTotal() - 1; i >= 0; i--)
      if(OrderSelect(i, SELECT_BY_POS, MODE_TRADES) && OrderMagicNumber() == magic) count++;
   return count;
}

// Lots in the market or waiting, on the whole account: every plan's and
// the person's own. The account ceiling is on all of it.
double CmaLotsOpenAll()
{
   double lots = 0;
   for(int i = OrdersTotal() - 1; i >= 0; i--)
      if(OrderSelect(i, SELECT_BY_POS, MODE_TRADES)) lots += OrderLots();
   return lots;
}

// Trades of this magic opened since server midnight, still open or closed
// since, plus its pending orders. A pending order that was deleted never
// became a trade and is not counted.
int CmaOrdersToday(const int magic)
{
   datetime dayStart = CmaDayStart();
   int count = 0;
   for(int i = OrdersTotal() - 1; i >= 0; i--)
   {
      if(!OrderSelect(i, SELECT_BY_POS, MODE_TRADES) || OrderMagicNumber() != magic) continue;
      if(OrderType() > OP_SELL || OrderOpenTime() >= dayStart) count++;
   }
   for(int j = OrdersHistoryTotal() - 1; j >= 0; j--)
   {
      if(!OrderSelect(j, SELECT_BY_POS, MODE_HISTORY) || OrderMagicNumber() != magic) continue;
      if(OrderType() <= OP_SELL && OrderOpenTime() >= dayStart) count++;
   }
   return count;
}

// Profit of open trades, swap and commission included. `all` is every
// order on the account; otherwise only this magic.
double CmaFloating(const int magic, const bool all)
{
   double sum = 0;
   for(int i = OrdersTotal() - 1; i >= 0; i--)
   {
      if(!OrderSelect(i, SELECT_BY_POS, MODE_TRADES)) continue;
      if(OrderType() > OP_SELL) continue;
      if(!all && OrderMagicNumber() != magic) continue;
      sum += OrderProfit() + OrderSwap() + OrderCommission();
   }
   return sum;
}

// Profit of trades closed since server midnight. Reads the terminal's
// account history, which holds what the Account History tab is set to
// show; the default shows everything.
double CmaClosedToday(const int magic, const bool all)
{
   datetime dayStart = CmaDayStart();
   double sum = 0;
   for(int i = OrdersHistoryTotal() - 1; i >= 0; i--)
   {
      if(!OrderSelect(i, SELECT_BY_POS, MODE_HISTORY)) continue;
      if(OrderType() > OP_SELL || OrderCloseTime() < dayStart) continue;
      if(!all && OrderMagicNumber() != magic) continue;
      sum += OrderProfit() + OrderSwap() + OrderCommission();
   }
   return sum;
}

// Today's loss as a percentage of the balance the day started with: closed
// and floating together. 0 when the day is flat or up.
double CmaDailyLossPct(const int magic, const bool all)
{
   double closedAll    = CmaClosedToday(0, true);
   double startBalance = AccountBalance() - closedAll;
   if(startBalance <= 0) return 100.0;
   double pnl = (all ? closedAll : CmaClosedToday(magic, false)) + CmaFloating(magic, all);
   if(pnl >= 0) return 0;
   return -pnl / startBalance * 100.0;
}

// Why the plan may not open anything right now, or "" when it may.
string CmaHaltReason()
{
   if(!CmaReady) return "the guard was not started (CmaInit)";
   if(IsTesting())
   {
      if(CmaTestMaxDailyLossPct > 0 && CmaDailyLossPct(CmaMagic, false) >= CmaTestMaxDailyLossPct)
         return "the plan's daily loss limit was reached";
      return "";
   }
   if(!CmaLimitsFresh()) return CmaLimitsError;
   if(CmaAccKill != 0) return "trading is stopped for this account";
   if(CmaKill != 0) return "this plan is stopped";
   if(CmaExpires <= CmaNow()) return "the limits have expired (the companion on this machine is not refreshing them)";
   if(CmaMaxLossPct <= 0 || CmaDailyLossPct(CmaMagic, false) >= CmaMaxLossPct)
      return "the plan's daily loss limit was reached";
   if(CmaAccMaxLossPct <= 0 || CmaDailyLossPct(CmaMagic, true) >= CmaAccMaxLossPct)
      return "the account's daily loss limit was reached";
   return "";
}

// True while the plan may not open a new order. The EA keeps managing what
// is already open: stops, exits and closes go through regardless.
bool CmaHalted()
{
   string why = CmaHaltReason();
   if(why == "") return false;
   CmaReason = why;
   CmaNote("halted: " + why);
   return true;
}

bool CmaSymbolAllowed(const string symbol)
{
   if(StringLen(CmaSymbols) == 0) return false;
   return StringFind("," + CmaSymbols + ",", "," + symbol + ",") >= 0;
}

bool CmaIsShort(const int cmd)
{
   return cmd == OP_SELL || cmd == OP_SELLLIMIT || cmd == OP_SELLSTOP;
}

bool CmaStopRequired()
{
   if(IsTesting()) return CmaTestRequireStopLoss;
   // Limits that cannot be read ask for a stop: the closed answer.
   if(!CmaLimitsOk) return true;
   return CmaRequireSL != 0;
}

// Why this order may not be sent, or "".
string CmaOrderRefusal(const string symbol, const int cmd, const double lots, const double sl, const int magic)
{
   if(!CmaReady) return "the guard was not started (CmaInit)";
   if(magic != CmaMagic) return "the order's magic number is not this plan's";
   if(cmd < OP_BUY || cmd > OP_SELLSTOP) return "unknown order type";
   if(lots <= 0) return "the lot size must be above zero";

   if(IsTesting())
   {
      string halted = CmaHaltReason();
      if(halted != "") return halted;
      if(CmaIsShort(cmd) && !CmaTestAllowShort) return "this plan may not sell short";
      if(CmaTestRequireStopLoss && sl <= 0) return "a stop loss is required";
      if(CmaTestMaxLotsPerOrder > 0 && lots > CmaTestMaxLotsPerOrder + CMA_LOT_EPSILON) return "the order is larger than the plan's lot limit";
      if(CmaTestMaxOpenPositions > 0 && CmaCountOpen(magic) >= CmaTestMaxOpenPositions) return "the plan already has its limit of open positions";
      if(CmaTestMaxOrdersPerDay > 0 && CmaOrdersToday(magic) >= CmaTestMaxOrdersPerDay) return "the plan already placed its limit of orders today";
      return "";
   }

   string why = CmaHaltReason();
   if(why != "") return why;
   if(!CmaSymbolAllowed(symbol)) return "this symbol is not on the plan's list";
   if(CmaIsShort(cmd) && CmaAllowShort == 0) return "this plan may not sell short";
   if(CmaRequireSL != 0 && sl <= 0) return "a stop loss is required";
   if(lots > CmaMaxLots + CMA_LOT_EPSILON) return "the order is larger than the plan's lot limit";
   if(CmaCountOpen(magic) >= CmaMaxOpen) return "the plan already has its limit of open positions";
   if(CmaOrdersToday(magic) >= CmaMaxPerDay) return "the plan already placed its limit of orders today";
   if(CmaLotsOpenAll() + lots > CmaAccMaxLots + CMA_LOT_EPSILON) return "the account's limit of open lots would be passed";
   return "";
}

string CmaTypeName(const int cmd)
{
   switch(cmd)
   {
      case OP_BUY:       return "buy";
      case OP_SELL:      return "sell";
      case OP_BUYLIMIT:  return "buy_limit";
      case OP_SELLLIMIT: return "sell_limit";
      case OP_BUYSTOP:   return "buy_stop";
      case OP_SELLSTOP:  return "sell_stop";
   }
   return "unknown";
}

string CmaJson(const string text)
{
   string out = "";
   int length = StringLen(text);
   for(int i = 0; i < length; i++)
   {
      ushort c = StringGetCharacter(text, i);
      if(c == '"' || c == '\\') out += "\\" + ShortToString(c);
      else if(c < 32)           out += " ";
      else                      out += ShortToString(c);
   }
   return out;
}

void CmaProposalRemoveAt(const int index)
{
   for(int i = index; i < CmaPropUsed - 1; i++)
   {
      CmaPropIds[i]       = CmaPropIds[i + 1];
      CmaPropSymbols[i]   = CmaPropSymbols[i + 1];
      CmaPropCmds[i]      = CmaPropCmds[i + 1];
      CmaPropLots[i]      = CmaPropLots[i + 1];
      CmaPropPrices[i]    = CmaPropPrices[i + 1];
      CmaPropSLs[i]       = CmaPropSLs[i + 1];
      CmaPropTPs[i]       = CmaPropTPs[i + 1];
      CmaPropDeadlines[i] = CmaPropDeadlines[i + 1];
      CmaPropComments[i]  = CmaPropComments[i + 1];
      CmaPropExpirations[i] = CmaPropExpirations[i + 1];
   }
   CmaPropUsed--;
}

// The owner's answers, then the deadlines: every waiting proposal of this
// chart either has its answer applied (CmaProposalFinish), runs out of time
// (the plan's default), or keeps waiting. Called on every check an EA makes
// (CmaPendingProposal, CmaPendingCount, CmaPropose), so it runs on ticks.
//
// No answer by the deadline is a skip. "Go ahead when nobody answers"
// (confirm_default=execute, only ever written for a plan the owner lets
// trade on its own) waits CMA_EXECUTE_GRACE more for the server's answer,
// then places with the same checks as a yes.
void CmaProposalsExpire()
{
   long now = CmaNow();
   for(int i = CmaPropUsed - 1; i >= 0; i--)
   {
      string path   = CMA_ANSWERS_FOLDER + "\\" + CmaPropIds[i] + ".json";
      string answer = CmaReadText(path);
      if(answer != "" && StringFind(answer, CMA_ANSWER_SCHEMA) >= 0 && CmaJsonValue(answer, "id") == CmaPropIds[i])
      {
         FileDelete(path);
         CmaProposalFinish(i, CmaJsonValue(answer, "decision") == "approve" ? "approve" : "skip", answer);
         continue;
      }
      if(CmaPropDeadlines[i] > now) continue;
      if(CmaConfirmDefault != "execute")
      {
         CmaProposalFinish(i, "timeout", "");
         continue;
      }
      if(CmaPropDeadlines[i] + CMA_EXECUTE_GRACE > now) continue;
      CmaProposalFinish(i, "approve", "");
   }
}

int CmaProposalIndex(const string symbol, const int cmd)
{
   for(int i = 0; i < CmaPropUsed; i++)
      if(CmaPropSymbols[i] == symbol && (cmd < 0 || CmaPropCmds[i] == cmd)) return i;
   return -1;
}

// The id of the proposal this chart's symbol is waiting on, or "" when
// there is none. An EA checks it to hold off looking for another setup.
string CmaPendingProposal(const string symbol = "")
{
   if(IsTesting()) return "";
   CmaProposalsExpire();
   int index = CmaProposalIndex(symbol == "" ? Symbol() : symbol, -1);
   return index < 0 ? "" : CmaPropIds[index];
}

int CmaPendingCount()
{
   if(IsTesting()) return 0;
   CmaProposalsExpire();
   return CmaPropUsed;
}

// The stored order of a pending proposal, for whoever applies the answer.
bool CmaProposalGet(const string id, string &symbol, int &cmd, double &lots, double &price, double &sl, double &tp, long &deadline)
{
   for(int i = 0; i < CmaPropUsed; i++)
   {
      if(CmaPropIds[i] != id) continue;
      symbol   = CmaPropSymbols[i];
      cmd      = CmaPropCmds[i];
      lots     = CmaPropLots[i];
      price    = CmaPropPrices[i];
      sl       = CmaPropSLs[i];
      tp       = CmaPropTPs[i];
      deadline = CmaPropDeadlines[i];
      return true;
   }
   return false;
}

// Forgets a proposal and removes its file (answered, or no longer wanted).
bool CmaProposalDrop(const string id)
{
   for(int i = 0; i < CmaPropUsed; i++)
   {
      if(CmaPropIds[i] != id) continue;
      CmaProposalRemoveAt(i);
      FileDelete(CMA_PROPOSALS_FOLDER + "\\" + id + ".json");
      return true;
   }
   return false;
}

// confirm=1: the order is written down for the owner instead of sent.
int CmaPropose(const string symbol, const int cmd, const double lots, const double price, const double sl, const double tp,
               const string comment, const int magic, const datetime expiration, const string rules)
{
   CmaProposalsExpire();
   // Already asked about this order on this symbol: one question, not one
   // per tick.
   if(CmaProposalIndex(symbol, cmd) >= 0) return CMA_ORDER_PENDING;
   if(CmaPropUsed >= CMA_MAX_PROPOSALS)
   {
      CmaReason = "too many orders are already waiting for an answer";
      CmaNote("refused: " + CmaReason);
      return CMA_ORDER_REFUSED;
   }

   long now      = CmaNow();
   long deadline = now + CmaConfirmTimeout;
   CmaPropSeq++;
   string id = IntegerToString(magic) + "_" + IntegerToString(now) + "_" + IntegerToString(CmaPropSeq);
   int digits = (int)MarketInfo(symbol, MODE_DIGITS);

   string body = "{";
   body += "\"schema\":\"" + CMA_PROPOSAL_SCHEMA + "\"";
   body += ",\"id\":\"" + id + "\"";
   body += ",\"magic\":" + IntegerToString(magic);
   body += ",\"symbol\":\"" + CmaJson(symbol) + "\"";
   body += ",\"side\":\"" + (CmaIsShort(cmd) ? "sell" : "buy") + "\"";
   body += ",\"type\":\"" + CmaTypeName(cmd) + "\"";
   body += ",\"lots\":" + DoubleToString(lots, 2);
   body += ",\"digits\":" + IntegerToString(digits);
   body += ",\"entry\":" + DoubleToString(price, digits);
   body += ",\"sl\":" + DoubleToString(sl, digits);
   body += ",\"tp\":" + DoubleToString(tp, digits);
   body += ",\"rules\":\"" + CmaJson(rules) + "\"";
   body += ",\"comment\":\"" + CmaJson(comment) + "\"";
   body += ",\"bid\":" + DoubleToString(MarketInfo(symbol, MODE_BID), digits);
   body += ",\"ask\":" + DoubleToString(MarketInfo(symbol, MODE_ASK), digits);
   body += ",\"expiration\":" + IntegerToString((long)expiration);
   body += ",\"server_time\":" + IntegerToString((long)TimeCurrent());
   body += ",\"created_epoch\":" + IntegerToString(now);
   body += ",\"deadline_epoch\":" + IntegerToString(deadline);
   body += ",\"default\":\"" + CmaConfirmDefault + "\"";
   body += ",\"max_slippage_points\":" + IntegerToString(CmaMaxSlippage);
   body += "}";

   FolderCreate(CMA_GUARD_FOLDER);
   FolderCreate(CMA_PROPOSALS_FOLDER);
   int handle = FileOpen(CMA_PROPOSALS_FOLDER + "\\" + id + ".json", FILE_WRITE | FILE_TXT | FILE_ANSI);
   if(handle == INVALID_HANDLE)
   {
      // Nobody can be asked, so nothing is sent.
      CmaReason = "the order could not be written down for confirmation";
      CmaNote("refused: " + CmaReason);
      return CMA_ORDER_REFUSED;
   }
   FileWriteString(handle, body + "\r\n");
   FileClose(handle);

   ArrayResize(CmaPropIds, CmaPropUsed + 1, CMA_MAX_PROPOSALS);
   ArrayResize(CmaPropSymbols, CmaPropUsed + 1, CMA_MAX_PROPOSALS);
   ArrayResize(CmaPropCmds, CmaPropUsed + 1, CMA_MAX_PROPOSALS);
   ArrayResize(CmaPropLots, CmaPropUsed + 1, CMA_MAX_PROPOSALS);
   ArrayResize(CmaPropPrices, CmaPropUsed + 1, CMA_MAX_PROPOSALS);
   ArrayResize(CmaPropSLs, CmaPropUsed + 1, CMA_MAX_PROPOSALS);
   ArrayResize(CmaPropTPs, CmaPropUsed + 1, CMA_MAX_PROPOSALS);
   ArrayResize(CmaPropDeadlines, CmaPropUsed + 1, CMA_MAX_PROPOSALS);
   CmaPropIds[CmaPropUsed]       = id;
   CmaPropSymbols[CmaPropUsed]   = symbol;
   CmaPropCmds[CmaPropUsed]      = cmd;
   CmaPropLots[CmaPropUsed]      = lots;
   CmaPropPrices[CmaPropUsed]    = price;
   CmaPropSLs[CmaPropUsed]       = sl;
   CmaPropTPs[CmaPropUsed]       = tp;
   CmaPropDeadlines[CmaPropUsed] = deadline;
   ArrayResize(CmaPropComments, CmaPropUsed + 1, CMA_MAX_PROPOSALS);
   ArrayResize(CmaPropExpirations, CmaPropUsed + 1, CMA_MAX_PROPOSALS);
   CmaPropComments[CmaPropUsed]    = comment;
   CmaPropExpirations[CmaPropUsed] = expiration;
   CmaPropUsed++;

   CmaReason = "waiting for the owner's answer";
   CmaNote("asked: " + CmaTypeName(cmd) + " " + DoubleToString(lots, 2) + " " + symbol + " (" + id + ")");
   return CMA_ORDER_PENDING;
}

// --- The owner's answer -------------------------------------------------

// A whole small file as one string, "" when it is not there.
string CmaReadText(const string path)
{
   if(!FileIsExist(path)) return "";
   int handle = FileOpen(path, FILE_READ | FILE_TXT | FILE_ANSI);
   if(handle == INVALID_HANDLE) return "";
   string text = "";
   while(!FileIsEnding(handle)) text += FileReadString(handle);
   FileClose(handle);
   return text;
}

// The plan's newest TradingView alert for this chart's pair (MT4 PR 30),
// as the companion wrote it (mt.signal): one line "<epoch>|buy|<id>" in
// cma\signals\<magic>_<symbol>.txt. True once per alert, when it is no
// older than maxAgeSeconds and says the direction asked for. An alert is
// only ever a signal: the plan's other rules, the guard and the question
// still decide whether anything is placed.
bool CmaSignal(const int dir, const int maxAgeSeconds)
{
   string path = "cma\\signals\\" + IntegerToString(CmaMagic) + "_" + Symbol() + ".txt";
   string text = CmaReadText(path);
   StringTrimRight(text);
   StringTrimLeft(text);
   if(text == "") return(false);
   string parts[];
   if(StringSplit(text, '|', parts) < 2) return(false);
   long at = StringToInteger(parts[0]);
   if(at <= 0 || CmaNow() - at > maxAgeSeconds) return(false);
   if((dir > 0 && parts[1] != "buy") || (dir < 0 && parts[1] != "sell")) return(false);
   string used = "CMA_SIG_" + IntegerToString(CmaMagic) + "_" + Symbol();
   if(GlobalVariableCheck(used) && GlobalVariableGet(used) >= (double)at) return(false);
   GlobalVariableSet(used, (double)at);
   return(true);
}

// The value of "key" in a flat JSON object the companion wrote: the text
// of a string, or a number as written. "" when the key is not there.
string CmaJsonValue(const string text, const string key)
{
   string needle = "\"" + key + "\":";
   int at = StringFind(text, needle);
   if(at < 0) return "";
   int length = StringLen(text);
   int start  = at + StringLen(needle);
   while(start < length && StringGetCharacter(text, start) == 32) start++;
   if(start < length && StringGetCharacter(text, start) == 34)
   {
      int close = StringFind(text, "\"", start + 1);
      return close < 0 ? "" : StringSubstr(text, start + 1, close - start - 1);
   }
   int end = start;
   while(end < length)
   {
      ushort c = StringGetCharacter(text, end);
      // , } space CR LF end a number
      if(c == 44 || c == 125 || c == 32 || c == 13 || c == 10) break;
      end++;
   }
   return StringSubstr(text, start, end - start);
}

// What came of an answer, for the companion to take to the server.
void CmaConfirmResult(const string id, const string decision, const bool placed, const int ticket, const double lots,
                      const string reason)
{
   FolderCreate(CMA_GUARD_FOLDER);
   FolderCreate(CMA_RESULTS_FOLDER);
   string body = "{";
   body += "\"schema\":\"" + CMA_RESULT_SCHEMA + "\"";
   body += ",\"id\":\"" + CmaJson(id) + "\"";
   body += ",\"magic\":" + IntegerToString(CmaMagic);
   body += ",\"decision\":\"" + decision + "\"";
   body += ",\"placed\":" + (placed ? "true" : "false");
   body += ",\"ticket\":" + IntegerToString(ticket);
   body += ",\"lots\":" + DoubleToString(lots, 2);
   body += ",\"reason\":\"" + CmaJson(reason) + "\"";
   body += ",\"epoch\":" + IntegerToString(CmaNow());
   body += "}";
   int handle = FileOpen(CMA_RESULTS_FOLDER + "\\" + id + ".json", FILE_WRITE | FILE_TXT | FILE_ANSI);
   if(handle == INVALID_HANDLE) return;
   FileWriteString(handle, body + "\r\n");
   FileClose(handle);
}

// The size a yes asks for: a lot size, a part of the asked size, or the
// asked size. Rounded DOWN to the lot step, never up; 0 when that is below
// the broker's smallest lot.
double CmaAnsweredLots(const string symbol, const double asked, const string answer)
{
   double lots = StringToDouble(CmaJsonValue(answer, "lots"));
   if(lots <= 0)
   {
      double factor = StringToDouble(CmaJsonValue(answer, "size_factor"));
      lots = factor > 0 ? asked * factor : asked;
   }
   double step = MarketInfo(symbol, MODE_LOTSTEP);
   if(step > 0) lots = MathFloor(lots / step + CMA_LOT_EPSILON) * step;
   if(lots < MarketInfo(symbol, MODE_MINLOT) || lots <= 0) return 0;
   return NormalizeDouble(lots, 2);
}

// The answer came later than the price: "" when the order still stands as
// asked, otherwise why it no longer does. `price` is what to send.
//   market order   the price may have moved at most the plan's slippage,
//                  and must not already be at the stop
//   pending order  its level must still be on the right side of the market
string CmaStaleReason(const string symbol, const int cmd, const double asked, const double sl, double &price)
{
   double point = MarketInfo(symbol, MODE_POINT);
   double ask   = MarketInfo(symbol, MODE_ASK);
   double bid   = MarketInfo(symbol, MODE_BID);
   double level = MarketInfo(symbol, MODE_STOPLEVEL) * point;
   if(point <= 0) return "the symbol's prices cannot be read";

   if(cmd == OP_BUY || cmd == OP_SELL)
   {
      price = cmd == OP_BUY ? ask : bid;
      double moved = MathAbs(price - asked) / point;
      if(moved > CmaMaxSlippage + CMA_LOT_EPSILON)
         return "the price moved " + DoubleToString(moved, 0) + " points since the question, more than the plan's " +
                IntegerToString(CmaMaxSlippage);
      if(sl > 0 && (cmd == OP_BUY ? price - sl : sl - price) <= level)
         return "the price is already at the stop loss";
      return "";
   }

   price = asked;
   bool stands = (cmd == OP_BUYLIMIT  && asked < ask - level) || (cmd == OP_SELLLIMIT && asked > bid + level) ||
                 (cmd == OP_BUYSTOP   && asked > ask + level) || (cmd == OP_SELLSTOP  && asked < bid - level);
   return stands ? "" : "the price already passed the entry";
}

// The answer applied: the proposal is forgotten, its file removed, the
// order placed or not, and what came of it written for the companion.
// decision: approve (a yes, or the plan's "go ahead" default), skip,
// timeout (no answer, skipped).
void CmaProposalFinish(const int index, const string decision, const string answer)
{
   string   id     = CmaPropIds[index];
   string   symbol = CmaPropSymbols[index];
   int      cmd    = CmaPropCmds[index];
   double   asked  = CmaPropLots[index];
   double   entry  = CmaPropPrices[index];
   double   sl     = CmaPropSLs[index];
   double   tp     = CmaPropTPs[index];
   string   note   = CmaPropComments[index];
   datetime expiry = CmaPropExpirations[index];
   CmaProposalRemoveAt(index);
   FileDelete(CMA_PROPOSALS_FOLDER + "\\" + id + ".json");

   if(decision != "approve")
   {
      string why = decision == "timeout" ? "no answer in time" : "the owner said skip";
      CmaNote("skipped " + id + ": " + why);
      CmaConfirmResult(id, decision, false, 0, 0, why);
      return;
   }

   double lots = CmaAnsweredLots(symbol, asked, answer);
   double price = 0;
   string why = lots <= 0 ? "that size is below the broker's smallest lot" : CmaStaleReason(symbol, cmd, entry, sl, price);
   // Everything the guard checks before an order, again, with the final size.
   if(why == "") why = CmaOrderRefusal(symbol, cmd, lots, sl, CmaMagic);
   if(why != "")
   {
      CmaReason = why;
      CmaNote("not placed " + id + ": " + why);
      CmaConfirmResult(id, decision, false, 0, lots, why);
      return;
   }

   int digits = (int)MarketInfo(symbol, MODE_DIGITS);
   ResetLastError();
   int ticket = OrderSend(symbol, cmd, lots, NormalizeDouble(price, digits), CmaMaxSlippage, sl, tp, note, CmaMagic, expiry, clrNONE);
   if(ticket < 0)
   {
      CmaReason = "the broker did not take the order (error " + IntegerToString(GetLastError()) + ")";
      CmaNote("failed " + id + ": " + CmaReason);
      CmaConfirmResult(id, decision, false, 0, lots, CmaReason);
      return;
   }
   CmaReason = "";
   CmaNote("sent: " + CmaTypeName(cmd) + " " + DoubleToString(lots, 2) + " " + symbol + " #" + IntegerToString(ticket) + " (" + id + ")");
   CmaConfirmResult(id, decision, true, ticket, lots, "");
}

// OrderSend, guarded. The same arguments in the same order, on the chart's
// own symbol; `rules` names the rule ids that fired, for the owner to see.
// Gives back the ticket, CMA_ORDER_PENDING (confirm mode: asked, not sent)
// or CMA_ORDER_REFUSED (see CmaLastReason()).
int CmaOrderSend(const int cmd, const double lots, const double price, const int slippage, const double sl, const double tp,
                 const string comment = "", const int magic = 0, const datetime expiration = 0,
                 const color arrow = clrNONE, const string rules = "")
{
   string symbol = Symbol();
   int orderMagic = magic == 0 ? CmaMagic : magic;

   string why = CmaOrderRefusal(symbol, cmd, lots, sl, orderMagic);
   if(why != "")
   {
      CmaReason = why;
      CmaNote("refused: " + why);
      return CMA_ORDER_REFUSED;
   }

   int slip = slippage;
   if(!IsTesting())
   {
      if(CmaConfirm != 0) return CmaPropose(symbol, cmd, lots, price, sl, tp, comment, orderMagic, expiration, rules);
      if(slip > CmaMaxSlippage) slip = CmaMaxSlippage;
   }

   ResetLastError();
   int ticket = OrderSend(symbol, cmd, lots, price, slip, sl, tp, comment, orderMagic, expiration, arrow);
   if(ticket < 0)
   {
      CmaReason = "the broker did not take the order (error " + IntegerToString(GetLastError()) + ")";
      CmaNote("failed: " + CmaTypeName(cmd) + " " + DoubleToString(lots, 2) + " " + symbol + ", " + CmaReason);
      return CMA_ORDER_REFUSED;
   }
   CmaReason = "";
   CmaNote("sent: " + CmaTypeName(cmd) + " " + DoubleToString(lots, 2) + " " + symbol + " #" + IntegerToString(ticket));
   return ticket;
}

// Is the selected order one this EA may touch? A plan's EA only its own
// magic; the bridge (CmaInit(0)) any plan's, never a trade with no magic,
// which is the person's own.
bool CmaOwnsSelected()
{
   if(OrderMagicNumber() == 0) return false;
   return CmaMagic == 0 || OrderMagicNumber() == CmaMagic;
}

// OrderModify, guarded. A change that only takes risk away (an open
// trade's stop kept or moved toward the price, any target) always goes
// through. A change that can add risk (a pending order's entry moved, a
// stop moved away or taken off) needs a plan that is not halted, and a
// required stop stays required. Nothing here is held for confirmation.
bool CmaOrderModify(const int ticket, const double price, const double sl, const double tp,
                    const datetime expiration = 0, const color arrow = clrNONE)
{
   if(!OrderSelect(ticket, SELECT_BY_TICKET) || OrderCloseTime() != 0)
   {
      CmaReason = "that order is not open";
      return false;
   }
   if(!CmaOwnsSelected())
   {
      CmaReason = "that order is not this plan's";
      return false;
   }

   int    type    = OrderType();
   double oldSl   = OrderStopLoss();
   bool   pending = type > OP_SELL;
   bool   tighter = sl > 0 && (oldSl == 0 || (type == OP_BUY ? sl >= oldSl : sl <= oldSl));
   bool   reduces = !pending && (tighter || (sl == oldSl && sl > 0));

   if(!reduces)
   {
      if(sl <= 0 && CmaStopRequired())
      {
         CmaReason = "a stop loss is required";
         CmaNote("refused change: " + CmaReason);
         return false;
      }
      string why = CmaHaltReason();
      if(why != "")
      {
         CmaReason = why;
         CmaNote("refused change: " + why);
         return false;
      }
   }

   ResetLastError();
   if(!OrderModify(ticket, price, sl, tp, expiration, arrow))
   {
      CmaReason = "the broker did not take the change (error " + IntegerToString(GetLastError()) + ")";
      return false;
   }
   CmaReason = "";
   CmaNote("changed #" + IntegerToString(ticket));
   return true;
}

// OrderClose, through the guard so every order call has one owner. Closing
// takes risk away: never refused for a kill or an expiry, never held.
bool CmaOrderClose(const int ticket, const double lots, const double price, const int slippage, const color arrow = clrNONE)
{
   if(!OrderSelect(ticket, SELECT_BY_TICKET) || OrderCloseTime() != 0)
   {
      CmaReason = "that order is not open";
      return false;
   }
   if(!CmaOwnsSelected())
   {
      CmaReason = "that order is not this plan's";
      return false;
   }
   ResetLastError();
   if(!OrderClose(ticket, lots, price, slippage, arrow))
   {
      CmaReason = "the broker did not close the trade (error " + IntegerToString(GetLastError()) + ")";
      return false;
   }
   CmaReason = "";
   CmaNote("closed #" + IntegerToString(ticket));
   return true;
}

// OrderDelete for a pending order, the same way.
bool CmaOrderDelete(const int ticket, const color arrow = clrNONE)
{
   if(!OrderSelect(ticket, SELECT_BY_TICKET) || OrderCloseTime() != 0)
   {
      CmaReason = "that order is not open";
      return false;
   }
   if(!CmaOwnsSelected())
   {
      CmaReason = "that order is not this plan's";
      return false;
   }
   ResetLastError();
   if(!OrderDelete(ticket, arrow))
   {
      CmaReason = "the broker did not delete the order (error " + IntegerToString(GetLastError()) + ")";
      return false;
   }
   CmaReason = "";
   CmaNote("deleted pending #" + IntegerToString(ticket));
   return true;
}

// Lots that put `riskPercent` of equity at risk over `stopDistance` (a
// price distance), rounded DOWN to the symbol's lot step. 0 when even the
// smallest lot would risk more: the size is never rounded up. The guard's
// lot limit still applies when the order is sent.
double CmaLotsForRisk(const double riskPercent, const double stopDistance)
{
   double tickValue = MarketInfo(Symbol(), MODE_TICKVALUE);
   double tickSize  = MarketInfo(Symbol(), MODE_TICKSIZE);
   double step      = MarketInfo(Symbol(), MODE_LOTSTEP);
   double minLot    = MarketInfo(Symbol(), MODE_MINLOT);
   double maxLot    = MarketInfo(Symbol(), MODE_MAXLOT);
   if(riskPercent <= 0 || stopDistance <= 0 || tickValue <= 0 || tickSize <= 0 || step <= 0) return 0;

   double perLot = stopDistance / tickSize * tickValue;
   if(perLot <= 0) return 0;
   double lots = MathFloor(AccountEquity() * riskPercent / 100.0 / perLot / step) * step;
   if(lots < minLot) return 0;
   if(maxLot > 0 && lots > maxLot) lots = maxLot;
   return NormalizeDouble(lots, 2);
}

#endif // CMA_GUARD_MQH
