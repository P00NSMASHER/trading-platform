import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {collectBroadV21, collectBroadOptionsV23, classifyCollectorFailureV25,
  classifyOptionFailureV24, shouldCollectBroadV26, shouldCollectSwingV29,
  coreQuoteBatchWithRecovery, validateQuote}
  from '../workers/tradier_poller_v24_candidate.mjs';

const NOW='2026-11-05T17:14:00.000Z';
const TIME=Date.parse(NOW);
const ROOTS=['IWM','TLT','GLD','XLF','XLE','SMH','AAPL','NVDA','AMD','MSFT','BAC',
'SOFI','F','PFE','XBI','XLI','XLK','XLP','XLU','HYG','GDX','TQQQ','SQQQ','DIA','META','TSLA'];

function makeEnv() {
  const records=[];
  const DB={
    prepare(sql) {
      if (/^\s*select/i.test(sql)) throw new Error('TEST_FORBIDDEN_D1_SELECT');
      return {
        bind(...args) {return {run:async()=>{records.push({sql,args});return {success:true};}}}
      };
    },
    async batch(statements) {
      return Promise.all(statements.map(x=>x.run()));
    }
  };
  return {env:{DB,TRADIER_TOKEN:'SYNTHETIC_NO_REAL_SECRET'},records};
}
function mockQuote(symbol,bid=100,ask=100.01) {
  return {symbol,bid,ask,bidsize:50,asksize:50,
    bid_date:NOW,ask_date:NOW,type:'etf'};
}
function vendor(url,request) {
  const u=new URL(url);
  assert.equal(request.method,'GET');
  assert.match(request.headers.Authorization,/^Bearer SYNTHETIC/);
  let response;
  if (u.pathname.endsWith('/options/expirations')) {
    response={expirations:{expiration:[{date:'2026-11-06',
      strikes:{strike:[100,101]}}]}};
  } else if (u.pathname.endsWith('/markets/quotes')) {
    const symbols=u.searchParams.get('symbols').split(',');
    const fullChain=u.searchParams.get('greeks')==='true';
    response={quotes:{quote:symbols.map(sym=>{
      if(!fullChain)return mockQuote(sym);
      const match=/^([A-Z]+)(\d{6})([CP])(\d{8})$/.exec(sym);
      assert.ok(match,'must use standard OCC option symbols');
      return {symbol:sym,type:'option',root_symbol:match[1],
        option_type:match[3]==='C'?'call':'put',
        expiration_date:'2026-11-06',strike:Number(match[4])/1000,
        contract_size:100,bid:0.5,ask:0.6,bidsize:20,asksize:20,
        bid_date:NOW,ask_date:NOW,
        greeks:{mid_iv:0.25,delta:0.3,updated_at:NOW},open_interest:250};
    })}};
  } else {
    throw new Error('Unexpected market-data route: '+u.pathname);
  }
  return Promise.resolve({status:200,ok:true,json:async()=>response});
}

test('broad and rotating option collectors reuse validated spot; zero D1 SELECTs',async()=>{
  const {env,records}=makeEnv();
  const sink={};
  const clock=()=>TIME;
  const broad=await collectBroadV21(env,new Date(NOW),vendor,clock,sink);
  assert.equal(broad,'broad_complete');
  assert.equal(sink.minute,NOW);
  assert.equal(Object.keys(sink.spots).length,ROOTS.length);
  for (const root of ROOTS) {
    assert.deepEqual(sink.spots[root],{bid:100,ask:100.01});
  }
  const option=await collectBroadOptionsV23(env,new Date(NOW),vendor,clock,sink);
  assert.equal(option,'option_complete');
  const optionEntries=records.filter(x=>x.sql.includes('INSERT INTO broad_options_v23'));
  const optionAudit=records.filter(x=>x.sql.includes('INSERT INTO broad_option_runs_v23'));
  assert.equal(optionEntries.length,4);
  assert.equal(optionAudit.length,1);
  assert.equal(optionAudit[0].args[3],'complete');
});

test('missing previous spot fails visibly rather than querying unbounded D1',async()=>{
  const {env,records}=makeEnv();
  const result=await collectBroadOptionsV23(env,new Date(NOW),vendor,()=>TIME,{
    minute:NOW,spots:{}
  });
  assert.equal(result,'option_error_underlying_spot_missing');
  assert.equal(records.filter(x=>x.sql.includes('INSERT INTO broad_option_runs_v23')).length,1);
  assert.equal(records.some(x=>/^\s*SELECT/i.test(x.sql)),false);
});

test('quota error classes are sanitized and do not embed provider secrets',()=>{
  assert.equal(classifyCollectorFailureV25("Your account exceeded the D1 daily row read quota"),
    'd1_read_quota');
  assert.equal(classifyCollectorFailureV25('D1 SQL database is unavailable'),'database_error');
  assert.equal(classifyCollectorFailureV25('an arbitrary secret token: REDACT_ME'),
    'collector_unknown_failure');
  assert.equal(classifyOptionFailureV24("Your account has exceeded D1's free tier daily row read limit"),
    'd1_read_quota');
  assert.equal(classifyOptionFailureV24('D1 SQL database is unavailable'),'database_error');
  assert.equal(classifyOptionFailureV24('provider_rate_limited'),'provider_rate_limited');
  assert.equal(classifyOptionFailureV24('an arbitrary secret token: REDACT_ME'),'option_unknown_failure');
});

test('five-minute broad sampling is closed-market-safe and independent of primary minute cadence', () => {
  for (const [scheduledAt, expected] of [
    ['2026-11-06T15:20:00.000Z', true],
    ['2026-11-06T15:21:00.000Z', false],
    ['2026-11-06T15:25:00.000Z', true],
    ['2026-11-06T14:25:00.000Z', false],
    ['2026-11-06T21:00:00.000Z', false],
    ['2026-11-07T15:20:00.000Z', false],
    ['2026-11-26T15:20:00.000Z', false],
  ]) {
    assert.equal(shouldCollectBroadV26(new Date(scheduledAt)), expected, scheduledAt);
  }
  assert.equal(shouldCollectBroadV26(new Date(NaN)), false);
  assert.equal(shouldCollectBroadV26(null), false);
  const source=readFileSync(new URL('../workers/tradier_poller_v24_candidate.mjs',import.meta.url),'utf8');
  const scheduled=source.slice(source.indexOf('async scheduled('),source.indexOf('/* v19 swing'));
  const primary=scheduled.indexOf('const outcome=await collectV19');
  const failure=scheduled.indexOf('TRADIER_COLLECTOR_NOT_VERIFIED');
  const cadence=scheduled.indexOf('shouldCollectBroadV26(new Date(_event?.scheduledTime))');
  const broad=scheduled.indexOf('const broad=await collectBroadV21');
  const option=scheduled.indexOf('const optionOutcome=await collectBroadOptionsV23');
  assert.ok(primary>=0&&failure>primary&&cadence>failure&&broad>cadence&&option>broad,
    'Run primary every scheduled minute; fail closed on its error; throttle only broad collectors');
});



test('supplemental swing is five-minute-gated while primary SPY/QQQ and paper remain minute-level', () => {
  for (const [scheduledAt, expected] of [
    ['2026-11-06T15:20:00.000Z', false],
    ['2026-11-06T15:21:00.000Z', false],
    ['2026-11-06T15:22:00.000Z', true],
    ['2026-11-06T15:25:00.000Z', false],
    ['2026-11-06T15:27:00.000Z', true],
    ['2026-11-06T14:25:00.000Z', false],
    ['2026-11-07T15:20:00.000Z', false],
    ['2026-11-26T15:20:00.000Z', false],
    ['2026-12-24T19:00:00.000Z', false],
  ]) {
    assert.equal(shouldCollectSwingV29(new Date(scheduledAt)), expected, scheduledAt);
  }
  assert.equal(shouldCollectSwingV29(new Date(NaN)), false);
  const source=readFileSync(new URL('../workers/tradier_poller_v24_candidate.mjs',import.meta.url),'utf8');
  const scheduled=source.slice(source.indexOf('async scheduled('),source.indexOf('/* v19 swing'));
  assert.match(scheduled,/const outcome=await collectV19\(env,new Date\(\),fetch,Date.now,\s*shouldCollectSwingV29\(new Date\(_event\?\.scheduledTime\)\)\)/);
  assert.ok(scheduled.indexOf('const paperResult=await runPaperResearch')>
    scheduled.indexOf('const outcome=await collectV19'), 'paper evaluation still follows core each minute');
  const swing=source.slice(source.indexOf('export async function collectV19('),
    source.indexOf('/* V21 additive broad-market'));
  const core=swing.indexOf('const legacy=await collect(env,now,fetcher,clock);');
  const skip=swing.indexOf('if(!collectSwing)return legacy;');
  const persist=swing.indexOf('await swingPersist(env,s.minute,accepted,clock)');
  assert.ok(core>=0&&skip>core&&persist>skip,
    'always collect original one-minute tape before conditionally skipping swing writes');
  assert.match(source,/const SWING_SOURCE='tradier_prod_rest_bidask_7_21d_v19_5min_not_executable'/);
});


function responseFor(quote, status=200, remaining='100') {
  return {status,ok:status>=200&&status<300,
    headers:{get:(key)=>key==='X-Ratelimit-Available'?remaining:null},
    json:async()=>({quotes:{quote}}),
    text:async()=>status===400?'Quota Violation':'test transient failure'};
}
const coreScore = result => ({score:result.quotes.length});

test('core quote batch uses one GET when complete', async () => {
  let count=0;
  const fetcher=async()=>{count++;return responseFor([mockQuote('SPY'),mockQuote('QQQ')]);};
  const out=await coreQuoteBatchWithRecovery('SYNTHETIC_NO_REAL_SECRET',
    ['SPY','QQQ'],coreScore,2,fetcher,()=>TIME);
  assert.equal(count,1);
  assert.equal(out.quality.score,2);
});

test('partial primary underlying batch receives at most one bounded recovery attempt', async () => {
  let count=0;
  const fetcher=async()=>responseFor(++count===1?[mockQuote('SPY')]:
    [mockQuote('SPY'),mockQuote('QQQ')]);
  const out=await coreQuoteBatchWithRecovery('SYNTHETIC_NO_REAL_SECRET',
    ['SPY','QQQ'],coreScore,2,fetcher,()=>TIME);
  assert.equal(count,2);
  assert.equal(out.quality.score,2);
});

test('a stale option-side batch never becomes verified without fresh source timestamps', async () => {
  let count=0;
  const stale={...mockQuote('SPY'),bid_date:new Date(TIME-180_000).toISOString()};
  const fetcher=async()=>responseFor(++count===1?[stale]:
    [mockQuote('SPY')]);
  const verify=batch=>({score:batch.quotes.filter(q=>
    validateQuote(q,batch.receivedAtMs)).length});
  const out=await coreQuoteBatchWithRecovery('SYNTHETIC_NO_REAL_SECRET',
    ['SPY'],verify,1,fetcher,()=>TIME);
  assert.equal(count,2);
  assert.equal(out.quality.score,1);
  assert.equal(validateQuote(stale,TIME),null);
});

test('one provider timeout or 503 may retry, but authorization and quota denials never do', async () => {
  for(const first of ['timeout','503']){
    let count=0;
    const fetcher=async()=>{
      count++;
      if(count===1&&first==='timeout')throw new Error('fetch failed: network timeout');
      return responseFor([mockQuote('SPY')],count===1?503:200);
    };
    const out=await coreQuoteBatchWithRecovery('SYNTHETIC_NO_REAL_SECRET',
      ['SPY'],coreScore,1,fetcher,()=>TIME);
    assert.equal(count,2,first);
    assert.equal(out.quality.score,1);
  }
  for(const status of [401,403,400,429]){
    let count=0;
    const fetcher=async()=>{count++;return responseFor([],status);};
    await assert.rejects(coreQuoteBatchWithRecovery('SYNTHETIC_NO_REAL_SECRET',
      ['SPY'],coreScore,1,fetcher,()=>TIME),/authorization_denied|provider_rate_limited/);
    assert.equal(count,1,status);
  }
});

test('persistent incomplete source evidence remains partial after bounded retries', async () => {
  let count=0;
  const fetcher=async()=>{count++;return responseFor([mockQuote('SPY')]);};
  const out=await coreQuoteBatchWithRecovery('SYNTHETIC_NO_REAL_SECRET',
    ['SPY','QQQ'],coreScore,2,fetcher,()=>TIME);
  assert.equal(count,2);
  assert.equal(out.quality.score,1);
});

test('no retry when provider signals low rate-limit headroom or minute is ending', async () => {
  for(const [time,remaining] of [[TIME,'1'],[TIME+50_000,'100']]){
    let count=0;
    const fetcher=async()=>{count++;return responseFor([mockQuote('SPY')],200,remaining);};
    const out=await coreQuoteBatchWithRecovery('SYNTHETIC_NO_REAL_SECRET',
      ['SPY','QQQ'],coreScore,2,fetcher,()=>time);
    assert.equal(count,1);
    assert.equal(out.quality.score,1);
  }
});

test('opt-in third primary stock probe accepts only genuinely fresh two-symbol source evidence', async () => {
  let count=0;
  const stale=symbol=>({...mockQuote(symbol),
    bid_date:new Date(TIME-180_000).toISOString(),ask_date:new Date(TIME-180_000).toISOString()});
  const fetcher=async()=>responseFor(++count<3?[stale('SPY'),stale('QQQ')]:
    [mockQuote('SPY'),mockQuote('QQQ')]);
  const verify=batch=>({score:batch.quotes.filter(q=>validateQuote(q,batch.receivedAtMs)).length});
  const out=await coreQuoteBatchWithRecovery('SYNTHETIC_NO_REAL_SECRET',
    ['SPY','QQQ'],verify,2,fetcher,()=>TIME,3);
  assert.equal(count,3);
  assert.equal(out.quality.score,2);
  assert.equal(validateQuote(stale('SPY'),TIME),null);
});

test('opt-in extra stock retry never violates rate limit or end-of-minute guard', async () => {
  for(const [clockMs,headroom] of [[TIME+50_000,'100'],[TIME,'1']]){
    let count=0;
    const fetcher=async()=>{count++;return responseFor([mockQuote('SPY')],200,headroom);};
    const out=await coreQuoteBatchWithRecovery('SYNTHETIC_NO_REAL_SECRET',
      ['SPY','QQQ'],coreScore,2,fetcher,()=>clockMs,3);
    assert.equal(count,1);
    assert.equal(out.quality.score,1);
  }
});
