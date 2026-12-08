//+------------------------------------------------------------------+
//| cma_stats.mqh                                                     |
//| Per-rule counters for a Configure My AI trading plan.             |
//|                                                                   |
//| A generated EA calls CmaStatsHit(ruleId, what) wherever a rule    |
//| does something, and CmaStatsWrite() in OnDeinit. The counts go    |
//| out as one small JSON file, so a backtest can show that every     |
//| rule did something and call out one that never fired.             |
//|                                                                   |
//|   int  OnInit()                    { CmaStatsInit(); ... }        |
//|   void OnDeinit(const int reason)  { CmaStatsWrite(); }           |
//|   CmaStatsHit("entry_1", CMA_STATS_SIGNAL_SEEN);                  |
//|   CmaStatsHit("spread_1", CMA_STATS_BLOCKED_BY);                  |
//|                                                                   |
//| Where the file lands: MQL4\Files\cma\stats.json on a chart. In    |
//| the Strategy Tester MT4 keeps an EA's files under tester\files    |
//| instead, so there it is tester\files\cma\stats.json; mt.test      |
//| reads either.                                                     |
//|                                                                   |
//| Tester-safe: counting is memory only (no file, no terminal call   |
//| per tick), there are no DLL imports and no WebRequest, and an     |
//| optimisation pass writes nothing.                                 |
//|                                                                   |
//| NOT YET COMPILED by a real MetaEditor (docs/mt4-spikes.md: no     |
//| terminal was available when this was written).                    |
//+------------------------------------------------------------------+
#property strict

#ifndef CMA_STATS_MQH
#define CMA_STATS_MQH

#define CMA_STATS_SCHEMA       "cma.stats/1"
#define CMA_STATS_FOLDER       "cma"
// The four things a rule can be counted doing.
#define CMA_STATS_SIGNAL_SEEN  "signal_seen"   // an entry rule's condition was true
#define CMA_STATS_BLOCKED_BY   "blocked_by"    // this filter stopped a signal
#define CMA_STATS_ENTERED      "entered"       // an order was placed on this rule
#define CMA_STATS_EXITED_BY    "exited_by"     // this exit rule closed a trade
// A plan has tens of rules, not thousands. Past this many different
// (rule, what) pairs the rest are counted as dropped rather than grown
// without end by a bug that makes up rule ids.
#define CMA_STATS_MAX          512

string CmaStatsRules[];
string CmaStatsWhats[];
int    CmaStatsCounts[];
int    CmaStatsUsed    = 0;
int    CmaStatsDropped = 0;

void CmaStatsInit()
{
   ArrayResize(CmaStatsRules, 0);
   ArrayResize(CmaStatsWhats, 0);
   ArrayResize(CmaStatsCounts, 0);
   CmaStatsUsed    = 0;
   CmaStatsDropped = 0;
}

// One more of `what` for `ruleId`. A short walk over a short list: cheap
// enough to call on every tick of an every-tick test.
void CmaStatsHit(const string ruleId, const string what)
{
   for(int i = 0; i < CmaStatsUsed; i++)
   {
      if(CmaStatsRules[i] == ruleId && CmaStatsWhats[i] == what)
      {
         CmaStatsCounts[i]++;
         return;
      }
   }
   if(CmaStatsUsed >= CMA_STATS_MAX)
   {
      CmaStatsDropped++;
      return;
   }
   ArrayResize(CmaStatsRules, CmaStatsUsed + 1, 64);
   ArrayResize(CmaStatsWhats, CmaStatsUsed + 1, 64);
   ArrayResize(CmaStatsCounts, CmaStatsUsed + 1, 64);
   CmaStatsRules[CmaStatsUsed]  = ruleId;
   CmaStatsWhats[CmaStatsUsed]  = what;
   CmaStatsCounts[CmaStatsUsed] = 1;
   CmaStatsUsed++;
}

// How many times so far. For the EA's own chart comment or a test.
int CmaStatsCount(const string ruleId, const string what)
{
   for(int i = 0; i < CmaStatsUsed; i++)
      if(CmaStatsRules[i] == ruleId && CmaStatsWhats[i] == what) return CmaStatsCounts[i];
   return 0;
}

// Text made safe to sit between JSON quotes.
string CmaStatsJson(const string text)
{
   string out = "";
   int length = StringLen(text);
   for(int i = 0; i < length; i++)
   {
      ushort c = StringGetCharacter(text, i);
      if(c == 34)       out += "\\\"";
      else if(c == 92)  out += "\\\\";
      else if(c < 32 || c > 126) out += "?";
      else              out += ShortToString(c);
   }
   return out;
}

// In the tester there is one run and one file. On a chart several charts
// of the same plan run at once (one per pair), so each writes its own.
string CmaStatsFileName()
{
   if(IsTesting()) return CMA_STATS_FOLDER + "\\stats.json";
   return CMA_STATS_FOLDER + "\\stats_" + WindowExpertName() + "_" + Symbol() + ".json";
}

// Writes the counters. Returns false when the file could not be written;
// that never stops the EA, the counts are a report and not a control.
bool CmaStatsWrite()
{
   if(IsOptimization()) return false;

   string body = "{\"schema\":\"" + CMA_STATS_SCHEMA + "\"";
   body += ",\"expert\":\"" + CmaStatsJson(WindowExpertName()) + "\"";
   body += ",\"symbol\":\"" + CmaStatsJson(Symbol()) + "\"";
   body += ",\"period\":" + IntegerToString(Period());
   body += ",\"tester\":" + (IsTesting() ? "true" : "false");
   body += ",\"written_at\":" + IntegerToString((long)TimeCurrent());
   body += ",\"dropped\":" + IntegerToString(CmaStatsDropped);
   body += ",\"rules\":{";

   // Grouped by rule: {"entry_1":{"signal_seen":12,"entered":4},...}
   bool firstRule = true;
   for(int i = 0; i < CmaStatsUsed; i++)
   {
      bool seenBefore = false;
      for(int k = 0; k < i; k++)
         if(CmaStatsRules[k] == CmaStatsRules[i]) { seenBefore = true; break; }
      if(seenBefore) continue;

      if(!firstRule) body += ",";
      firstRule = false;
      body += "\"" + CmaStatsJson(CmaStatsRules[i]) + "\":{";
      bool firstWhat = true;
      for(int j = i; j < CmaStatsUsed; j++)
      {
         if(CmaStatsRules[j] != CmaStatsRules[i]) continue;
         if(!firstWhat) body += ",";
         firstWhat = false;
         body += "\"" + CmaStatsJson(CmaStatsWhats[j]) + "\":" + IntegerToString(CmaStatsCounts[j]);
      }
      body += "}";
   }
   body += "}}";

   FolderCreate(CMA_STATS_FOLDER);
   int handle = FileOpen(CmaStatsFileName(), FILE_WRITE | FILE_TXT | FILE_ANSI);
   if(handle == INVALID_HANDLE)
   {
      Print("cma_stats: could not write ", CmaStatsFileName(), ", error ", GetLastError());
      return false;
   }
   FileWriteString(handle, body + "\r\n");
   FileClose(handle);
   return true;
}

#endif // CMA_STATS_MQH
