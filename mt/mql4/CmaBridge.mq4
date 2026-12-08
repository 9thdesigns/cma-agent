//+------------------------------------------------------------------+
//| CmaBridge.mq4                                                     |
//| The Configure My AI bridge: one small EA on one chart.            |
//|                                                                   |
//| It never decides to trade. Every few seconds it does two things:  |
//|                                                                   |
//| 1. Writes MQL4\Files\cma\state.txt, which the companion on this   |
//|    machine reads: an [account] section (heartbeat, connected,     |
//|    demo or real, login and server, balance, equity) and one       |
//|    [plan:<magic>] section                                         |
//|    per plan (its charts' heartbeat, open positions with symbol,   |
//|    lots and profit, profit closed today, last action).            |
//|                                                                   |
//| 2. Carries out the commands the companion leaves in               |
//|    cma\commands\<id>.json. There are exactly two, and both only   |
//|    take risk away:                                                |
//|      close_all       close every trade and delete every pending   |
//|                      order of one plan (by magic)                 |
//|      delete_pending  delete one plan's pending orders             |
//|    The answer goes to cma\results\<id>.json and the command file  |
//|    is removed. Orders go through cma_guard.mqh, like every        |
//|    order of every plan. A trade with no magic number is the       |
//|    person's own and is never touched.                             |
//|                                                                   |
//| NOT YET COMPILED by a real MetaEditor (docs/mt4-spikes.md: no     |
//| terminal was available when this was written).                    |
//+------------------------------------------------------------------+
#property strict
#property description "Configure My AI bridge: reports plan state, closes a plan's orders on request."

#include <cma_guard.mqh>

input int CmaBridgeSeconds = 3;       // how often state.txt is written

#define BRIDGE_STATE_SCHEMA   "cma.state/1"
#define BRIDGE_STATE_FILE     "cma\\state.txt"
#define BRIDGE_STATE_SCRATCH  "cma\\state.tmp"
#define BRIDGE_COMMANDS       "cma\\commands"
#define BRIDGE_RESULTS        "cma\\results"
#define BRIDGE_MAX_PLANS      32
#define BRIDGE_MAX_COMMANDS   20
#define BRIDGE_MAX_POSITIONS  50
// A close asked for by the owner should go through on a moving market.
#define BRIDGE_CLOSE_SLIPPAGE 50

int    BridgeMagics[];
int    BridgeMagicCount = 0;
string BridgeLastAction = "";
long   BridgeLastActionAt = 0;

int OnInit()
{
   CmaInit(0);                         // 0: the bridge, not a plan
   FolderCreate("cma");
   FolderCreate(BRIDGE_COMMANDS);
   FolderCreate(BRIDGE_RESULTS);
   EventSetTimer(CmaBridgeSeconds < 1 ? 1 : CmaBridgeSeconds);
   BridgeWriteState();
   return INIT_SUCCEEDED;
}

void OnDeinit(const int reason)
{
   EventKillTimer();
}

void OnTick()
{
}

void OnTimer()
{
   BridgeRunCommands();
   BridgeWriteState();
}

void BridgeAddMagic(const int magic)
{
   if(magic <= 0 || BridgeMagicCount >= BRIDGE_MAX_PLANS) return;
   for(int i = 0; i < BridgeMagicCount; i++)
      if(BridgeMagics[i] == magic) return;
   ArrayResize(BridgeMagics, BridgeMagicCount + 1, BRIDGE_MAX_PLANS);
   BridgeMagics[BridgeMagicCount] = magic;
   BridgeMagicCount++;
}

// Which plans there are to report: every [plan:<magic>] in limits.txt,
// every chart that has sent a heartbeat, and every magic with an order
// open (a plan whose chart is gone still has its trades).
void BridgeFindPlans()
{
   BridgeMagicCount = 0;
   ArrayResize(BridgeMagics, 0);

   int handle = FileOpen(CMA_LIMITS_FILE, FILE_READ | FILE_TXT | FILE_ANSI | FILE_SHARE_READ | FILE_SHARE_WRITE);
   if(handle != INVALID_HANDLE)
   {
      while(!FileIsEnding(handle))
      {
         string line = CmaTrim(FileReadString(handle));
         if(StringFind(line, "[plan:") != 0) continue;
         int end = StringFind(line, "]");
         if(end > 6) BridgeAddMagic((int)StringToInteger(StringSubstr(line, 6, end - 6)));
      }
      FileClose(handle);
   }

   for(int g = GlobalVariablesTotal() - 1; g >= 0; g--)
   {
      string name = GlobalVariableName(g);
      if(StringFind(name, "CMA_HB_") != 0) continue;
      int cut = StringFind(name, "_", 7);
      if(cut > 7) BridgeAddMagic((int)StringToInteger(StringSubstr(name, 7, cut - 7)));
   }

   for(int i = OrdersTotal() - 1; i >= 0; i--)
      if(OrderSelect(i, SELECT_BY_POS, MODE_TRADES)) BridgeAddMagic(OrderMagicNumber());
}

// One line of a file, or "" when it is not there.
string BridgeFirstLine(const string file)
{
   int handle = FileOpen(file, FILE_READ | FILE_TXT | FILE_ANSI | FILE_SHARE_READ | FILE_SHARE_WRITE);
   if(handle == INVALID_HANDLE) return "";
   string line = FileIsEnding(handle) ? "" : CmaTrim(FileReadString(handle));
   FileClose(handle);
   return line;
}

// A value on one line: no line breaks, and no "=" games with a section.
string BridgeClean(const string text)
{
   string out = text;
   StringReplace(out, "\r", " ");
   StringReplace(out, "\n", " ");
   StringReplace(out, "[", "(");
   StringReplace(out, "]", ")");
   return out;
}

string BridgePlanSection(const int magic)
{
   string prefix = "CMA_HB_" + IntegerToString(magic) + "_";
   int    prefixLength = StringLen(prefix);
   long   beat = 0;
   string charts = "";
   for(int g = GlobalVariablesTotal() - 1; g >= 0; g--)
   {
      string name = GlobalVariableName(g);
      if(StringFind(name, prefix) != 0) continue;
      long at = (long)GlobalVariableGet(name);
      if(at > beat) beat = at;
      charts += (charts == "" ? "" : ",") + StringSubstr(name, prefixLength);
   }

   int    open = 0, pending = 0;
   double lots = 0, floating = 0;
   string positions = "";
   int    listed = 0;
   for(int i = OrdersTotal() - 1; i >= 0; i--)
   {
      if(!OrderSelect(i, SELECT_BY_POS, MODE_TRADES) || OrderMagicNumber() != magic) continue;
      double profit = OrderProfit() + OrderSwap() + OrderCommission();
      int    digits = (int)MarketInfo(OrderSymbol(), MODE_DIGITS);
      if(OrderType() <= OP_SELL) { open++; lots += OrderLots(); floating += profit; }
      else                       { pending++; profit = 0; }
      if(listed >= BRIDGE_MAX_POSITIONS) continue;
      listed++;
      // position=<ticket>|<symbol>|<type>|<lots>|<open price>|<sl>|<tp>|<profit>
      positions += "position=" + IntegerToString(OrderTicket()) + "|" + OrderSymbol() + "|" + CmaTypeName(OrderType())
                 + "|" + DoubleToString(OrderLots(), 2) + "|" + DoubleToString(OrderOpenPrice(), digits)
                 + "|" + DoubleToString(OrderStopLoss(), digits) + "|" + DoubleToString(OrderTakeProfit(), digits)
                 + "|" + DoubleToString(profit, 2) + "\r\n";
   }

   string last = BridgeFirstLine("cma\\last_" + IntegerToString(magic) + ".txt");
   int    bar  = StringFind(last, "|");

   string body = "[plan:" + IntegerToString(magic) + "]\r\n";
   body += "heartbeat_epoch=" + IntegerToString(beat) + "\r\n";
   body += "charts=" + charts + "\r\n";
   body += "open_positions=" + IntegerToString(open) + "\r\n";
   body += "pending_orders=" + IntegerToString(pending) + "\r\n";
   body += "open_lots=" + DoubleToString(lots, 2) + "\r\n";
   body += "floating_pnl=" + DoubleToString(floating, 2) + "\r\n";
   body += "closed_pnl_today=" + DoubleToString(CmaClosedToday(magic, false), 2) + "\r\n";
   body += "orders_today=" + IntegerToString(CmaOrdersToday(magic)) + "\r\n";
   body += "last_action_epoch=" + (bar > 0 ? StringSubstr(last, 0, bar) : "0") + "\r\n";
   body += "last_action=" + (bar > 0 ? BridgeClean(StringSubstr(last, bar + 1)) : "") + "\r\n";
   body += positions;
   return body;
}

void BridgeWriteState()
{
   BridgeFindPlans();

   string body = "schema=" + BRIDGE_STATE_SCHEMA + "\r\n";
   body += "[account]\r\n";
   body += "heartbeat_epoch=" + IntegerToString(CmaNow()) + "\r\n";
   body += "server_time=" + IntegerToString((long)TimeCurrent()) + "\r\n";
   body += "connected=" + (IsConnected() ? "1" : "0") + "\r\n";
   body += "account_mode=" + (IsDemo() ? "demo" : "real") + "\r\n";
   // Which account this is, so a sign-in can be checked against the one
   // that was asked for. A number and a server name, never a password.
   body += "login=" + IntegerToString(AccountNumber()) + "\r\n";
   body += "server=" + BridgeClean(AccountServer()) + "\r\n";
   body += "trade_allowed=" + (IsTradeAllowed() ? "1" : "0") + "\r\n";
   body += "currency=" + BridgeClean(AccountCurrency()) + "\r\n";
   body += "balance=" + DoubleToString(AccountBalance(), 2) + "\r\n";
   body += "equity=" + DoubleToString(AccountEquity(), 2) + "\r\n";
   body += "closed_pnl_today=" + DoubleToString(CmaClosedToday(0, true), 2) + "\r\n";
   body += "last_action_epoch=" + IntegerToString(BridgeLastActionAt) + "\r\n";
   body += "last_action=" + BridgeClean(BridgeLastAction) + "\r\n";
   for(int i = 0; i < BridgeMagicCount; i++) body += BridgePlanSection(BridgeMagics[i]);

   // Written beside the file and moved over it, so the companion never
   // reads half a state.
   int handle = FileOpen(BRIDGE_STATE_SCRATCH, FILE_WRITE | FILE_TXT | FILE_ANSI);
   if(handle == INVALID_HANDLE) return;
   FileWriteString(handle, body);
   FileClose(handle);
   FileMove(BRIDGE_STATE_SCRATCH, 0, BRIDGE_STATE_FILE, FILE_REWRITE);
}

string BridgeReadAll(const string file)
{
   int handle = FileOpen(file, FILE_READ | FILE_TXT | FILE_ANSI | FILE_SHARE_READ | FILE_SHARE_WRITE);
   if(handle == INVALID_HANDLE) return "";
   string body = "";
   while(!FileIsEnding(handle) && StringLen(body) < 4000) body += FileReadString(handle) + " ";
   FileClose(handle);
   return body;
}

// The command files are written by the companion in one fixed, flat shape
// ({"action":"close_all","magic":70500,...}), so two small readers are all
// the JSON this needs.
string BridgeJsonText(const string body, const string key)
{
   int at = StringFind(body, "\"" + key + "\"");
   if(at < 0) return "";
   int colon = StringFind(body, ":", at);
   if(colon < 0) return "";
   int open = StringFind(body, "\"", colon);
   if(open < 0) return "";
   int shut = StringFind(body, "\"", open + 1);
   if(shut < 0) return "";
   return StringSubstr(body, open + 1, shut - open - 1);
}

long BridgeJsonNumber(const string body, const string key)
{
   int at = StringFind(body, "\"" + key + "\"");
   if(at < 0) return 0;
   int colon = StringFind(body, ":", at);
   if(colon < 0) return 0;
   string digits = "";
   int length = StringLen(body);
   for(int i = colon + 1; i < length; i++)
   {
      ushort c = StringGetCharacter(body, i);
      if(c == ' ') continue;
      if(c < '0' || c > '9') break;
      digits += ShortToString(c);
   }
   return StringToInteger(digits);
}

// Closes or deletes one plan's orders. `everything` false leaves open
// trades alone and only deletes what is still pending.
void BridgeClear(const int magic, const bool everything, int &closed, int &deleted, int &failed)
{
   closed = 0; deleted = 0; failed = 0;
   int tickets[];
   int count = 0;
   for(int i = OrdersTotal() - 1; i >= 0; i--)
   {
      if(!OrderSelect(i, SELECT_BY_POS, MODE_TRADES) || OrderMagicNumber() != magic) continue;
      ArrayResize(tickets, count + 1, 32);
      tickets[count] = OrderTicket();
      count++;
   }
   for(int k = 0; k < count; k++)
   {
      if(!OrderSelect(tickets[k], SELECT_BY_TICKET)) continue;
      int    type   = OrderType();
      double lots   = OrderLots();
      string symbol = OrderSymbol();
      if(type > OP_SELL)
      {
         if(CmaOrderDelete(tickets[k])) deleted++; else failed++;
         continue;
      }
      if(!everything) continue;
      RefreshRates();
      double price = MarketInfo(symbol, type == OP_BUY ? MODE_BID : MODE_ASK);
      if(CmaOrderClose(tickets[k], lots, price, BRIDGE_CLOSE_SLIPPAGE)) closed++; else failed++;
   }
}

void BridgeRunCommand(const string fileName)
{
   string path = BRIDGE_COMMANDS + "\\" + fileName;
   string body = BridgeReadAll(path);
   string action = BridgeJsonText(body, "action");
   int    magic  = (int)BridgeJsonNumber(body, "magic");
   long   expires = BridgeJsonNumber(body, "expires_epoch");

   int closed = 0, deleted = 0, failed = 0;
   bool ok = false;
   string note = "";
   if(magic <= 0)                                       note = "no plan was named";
   else if(expires <= CmaNow())                         note = "the command was too old to carry out";
   else if(action == "close_all")                       { BridgeClear(magic, true, closed, deleted, failed); ok = failed == 0; }
   else if(action == "delete_pending")                  { BridgeClear(magic, false, closed, deleted, failed); ok = failed == 0; }
   else                                                 note = "unknown command";
   if(note == "" && !ok) note = CmaLastReason();

   string stem = StringSubstr(fileName, 0, StringLen(fileName) - 5);     // without ".json"
   string result = "{\"schema\":\"cma.result/1\",\"id\":\"" + CmaJson(stem) + "\"";
   result += ",\"action\":\"" + CmaJson(action) + "\"";
   result += ",\"magic\":" + IntegerToString(magic);
   result += ",\"ok\":" + (ok ? "true" : "false");
   result += ",\"closed\":" + IntegerToString(closed);
   result += ",\"deleted\":" + IntegerToString(deleted);
   result += ",\"failed\":" + IntegerToString(failed);
   result += ",\"note\":\"" + CmaJson(note) + "\"";
   result += ",\"done_epoch\":" + IntegerToString(CmaNow()) + "}";

   int handle = FileOpen(BRIDGE_RESULTS + "\\" + stem + ".json", FILE_WRITE | FILE_TXT | FILE_ANSI);
   if(handle != INVALID_HANDLE)
   {
      FileWriteString(handle, result + "\r\n");
      FileClose(handle);
   }
   FileDelete(path);

   BridgeLastActionAt = CmaNow();
   BridgeLastAction = action + " for plan " + IntegerToString(magic) + ": closed " + IntegerToString(closed)
                    + ", deleted " + IntegerToString(deleted) + ", failed " + IntegerToString(failed)
                    + (note == "" ? "" : " (" + note + ")");
   Print("CmaBridge: ", BridgeLastAction);
}

void BridgeRunCommands()
{
   // Names first, then the work: a folder is not listed while files in it
   // are being deleted.
   string names[];
   int count = 0;
   string name = "";
   long search = FileFindFirst(BRIDGE_COMMANDS + "\\*.json", name);
   if(search == INVALID_HANDLE) return;
   do
   {
      if(count >= BRIDGE_MAX_COMMANDS) break;
      if(StringLen(name) <= 5) continue;
      ArrayResize(names, count + 1, BRIDGE_MAX_COMMANDS);
      names[count] = name;
      count++;
   }
   while(FileFindNext(search, name));
   FileFindClose(search);

   for(int i = 0; i < count; i++) BridgeRunCommand(names[i]);
}
